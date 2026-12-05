import { Hono } from "hono";
import { requireSameOrigin } from "./csrf.ts";
import { composeApi } from "./compose.ts";
import {
  AttachmentInputError,
  type OutboundAttachmentInput,
} from "../email/attachments";
import { ReplyIntentError, sendReplyAttempt } from "../email/reply";
import {
  deleteInbox,
  InboxDeletionError,
  purgeInboxObjects,
} from "../inbox/delete";
import {
  getTagsForThreads,
  listWorkspaceTags,
  normalizeTagName,
  TagInputError,
} from "../inbox/tags";
import { validatePushSubscription } from "../notifications/push";
import type {
  Attachment,
  BrowserPushSubscription,
  GeneralSettings,
  Mailbox,
  Message,
} from "../../shared/types";

export const api = new Hono<{ Bindings: Env }>();
api.use("*", requireSameOrigin);
api.route("/compose", composeApi);

api.get("/settings/general", async (c) => {
  const [settings, subscriptions] = await Promise.all([
    c.env.DB.prepare(
      "SELECT browser_notifications_enabled FROM global_settings WHERE id = 1",
    ).first<{ browser_notifications_enabled: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS count FROM push_subscriptions")
      .first<{ count: number }>(),
  ]);
  const configured = Boolean(
    c.env.VAPID_PUBLIC_KEY && c.env.VAPID_PRIVATE_JWK && c.env.VAPID_SUBJECT,
  );
  const result: GeneralSettings = {
    browser_notifications_enabled: Boolean(settings?.browser_notifications_enabled),
    browser_notifications_configured: configured,
    push_subscription_count: Number(subscriptions?.count ?? 0),
    vapid_public_key: configured ? c.env.VAPID_PUBLIC_KEY! : null,
  };
  return c.json(result);
});

api.post("/settings/browser-notifications", async (c) => {
  if (!c.env.VAPID_PUBLIC_KEY || !c.env.VAPID_PRIVATE_JWK || !c.env.VAPID_SUBJECT) {
    return c.json({ error: "Browser notifications are not configured on this server" }, 503);
  }

  const subscription = await c.req.json<BrowserPushSubscription>();
  if (!validatePushSubscription(subscription)) {
    return c.json({ error: "The browser returned an invalid Push Subscription" }, 400);
  }

  const userAgent = c.req.header("User-Agent")?.slice(0, 512) ?? null;
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO push_subscriptions
         (endpoint, expiration_time, p256dh, auth, user_agent)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         expiration_time = excluded.expiration_time,
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         user_agent = excluded.user_agent,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    ).bind(
      subscription.endpoint,
      subscription.expirationTime ?? null,
      subscription.keys.p256dh,
      subscription.keys.auth,
      userAgent,
    ),
    c.env.DB.prepare(
      `UPDATE global_settings
       SET browser_notifications_enabled = 1,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = 1`,
    ),
  ]);
  return c.json({ ok: true });
});

api.delete("/settings/browser-notifications", async (c) => {
  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE global_settings
       SET browser_notifications_enabled = 0,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = 1`,
    ),
    c.env.DB.prepare("DELETE FROM push_subscriptions"),
  ]);
  return c.json({ ok: true });
});

api.get("/mailboxes", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT m.*,
       (SELECT COUNT(*) FROM threads t
        WHERE t.mailbox_id = m.id AND t.is_read = 0 AND t.status != 'archived') AS unread_count,
       EXISTS (SELECT 1 FROM threads t JOIN messages msg ON msg.thread_id = t.id
        WHERE t.mailbox_id = m.id AND msg.direction = 'inbound') AS has_received
     FROM mailboxes m ORDER BY m.address`,
  ).all<Omit<Mailbox, "has_received"> & { has_received: number }>();
  return c.json(results.map((row) => ({ ...row, has_received: row.has_received === 1 })));
});

api.delete("/mailboxes/:id", async (c) => {
  const id = parsePositiveId(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid inbox" }, 400);

  const body = await c.req.json<{ confirm_address?: unknown }>().catch(() => null);
  if (!body || typeof body.confirm_address !== "string") {
    return c.json({ error: "Type the inbox address to confirm deletion" }, 400);
  }

  try {
    const deleted = await deleteInbox(c.env, {
      id,
      confirmAddress: body.confirm_address,
    });
    c.executionCtx.waitUntil(
      purgeInboxObjects(c.env.RAW, deleted.id).catch((error) => {
        console.error("Inbox object cleanup failed", {
          inboxId: deleted.id,
          error,
        });
      }),
    );
    return c.json({
      ok: true,
      deleted_id: deleted.id,
      domain_id: deleted.domainId,
    });
  } catch (error) {
    if (error instanceof InboxDeletionError) {
      return c.json({ error: error.message }, error.status);
    }
    throw error;
  }
});

api.get("/tags", async (c) => {
  const tags = await listWorkspaceTags(c.env);
  return c.json(tags);
});

api.get("/threads", async (c) => {
  const mailboxId = c.req.query("mailbox_id");
  const rawTag = c.req.query("tag");
  let tag: string | null = null;
  if (rawTag !== undefined && rawTag.trim() !== "") {
    try {
      tag = normalizeTagName(rawTag);
    } catch (error) {
      return c.json(
        { error: error instanceof TagInputError ? error.message : "Invalid tag" },
        400,
      );
    }
  }
  const status = c.req.query("status") ?? "open";
  if (!["open", "archived", "needs_human"].includes(status)) {
    return c.json({ error: "status must be open, archived or needs_human" }, 400);
  }
  const beforeAt = c.req.query("before_at") ?? "";
  const beforeId = parsePositiveId(c.req.query("before_id") ?? "") ?? 0;
  const conditions = [
    "t.status = ?2",
    "(?3 = '' OR t.last_message_at < ?3 OR (t.last_message_at = ?3 AND t.id < ?4))",
  ];
  if (mailboxId) conditions.push("t.mailbox_id = ?1");
  if (c.req.query("unread") === "1") conditions.push("t.is_read = 0");
  if (tag !== null) {
    conditions.push(
      `EXISTS (
         SELECT 1 FROM thread_tags tt
         JOIN tags tg ON tg.id = tt.tag_id
         WHERE tt.thread_id = t.id AND tg.name = ?5 COLLATE NOCASE
       )`,
    );
  }
  const { results } = await c.env.DB.prepare(
    `SELECT t.*, m.address AS mailbox_address, m.color AS mailbox_color,
       COALESCE(
         latest_inbound.from_name,
         latest_inbound.from_address,
         CASE WHEN latest_message.direction = 'outbound'
           THEN 'To: ' || COALESCE(json_extract(latest_message.to_addresses, '$[0]'), '')
         END
       ) AS last_from,
       latest_inbound.from_address AS last_from_address,
       latest_message.direction AS last_message_direction
     FROM threads t
     JOIN mailboxes m ON m.id = t.mailbox_id
     LEFT JOIN messages latest_message ON latest_message.id = (
       SELECT lm.id FROM messages lm WHERE lm.thread_id = t.id
       ORDER BY lm.created_at DESC, lm.id DESC LIMIT 1
     )
     LEFT JOIN messages latest_inbound ON latest_inbound.id = (
       SELECT li.id FROM messages li
       WHERE li.thread_id = t.id AND li.direction = 'inbound'
       ORDER BY li.created_at DESC, li.id DESC LIMIT 1
     )
     WHERE ${conditions.join(" AND ")}
     ORDER BY t.last_message_at DESC, t.id DESC LIMIT ${THREAD_PAGE_SIZE}`,
  )
    .bind(mailboxId ?? 0, status, beforeAt, beforeId, tag ?? "")
    .all<{ id: number } & Record<string, unknown>>();
  const tagsByThread = await getTagsForThreads(
    c.env.DB,
    results.map((row) => row.id),
  );
  return c.json(
    results.map((row) => ({
      ...row,
      tags: tagsByThread.get(row.id) ?? [],
    })),
  );
});

api.get("/threads/:id", async (c) => {
  const id = c.req.param("id");
  const thread = await c.env.DB.prepare(
    `SELECT t.*, m.address AS mailbox_address, m.color AS mailbox_color,
       COALESCE(
         latest_inbound.from_name,
         latest_inbound.from_address,
         CASE WHEN latest_message.direction = 'outbound'
           THEN 'To: ' || COALESCE(json_extract(latest_message.to_addresses, '$[0]'), '')
         END
       ) AS last_from,
       latest_inbound.from_address AS last_from_address,
       latest_message.direction AS last_message_direction
     FROM threads t
     JOIN mailboxes m ON m.id = t.mailbox_id
     LEFT JOIN messages latest_message ON latest_message.id = (
       SELECT lm.id FROM messages lm WHERE lm.thread_id = t.id
       ORDER BY lm.created_at DESC, lm.id DESC LIMIT 1
     )
     LEFT JOIN messages latest_inbound ON latest_inbound.id = (
       SELECT li.id FROM messages li
       WHERE li.thread_id = t.id AND li.direction = 'inbound'
       ORDER BY li.created_at DESC, li.id DESC LIMIT 1
     )
     WHERE t.id = ?`,
  )
    .bind(id)
    .first();
  if (!thread) return c.json({ error: "thread not found" }, 404);

  const messages = await c.env.DB.prepare(
    "SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at",
  )
    .bind(id)
    .all();

  const messageRows = messages.results as unknown as Message[];
  const messageIds = messageRows.map((message) => message.id);
  let attachments: Attachment[] = [];
  if (messageIds.length > 0) {
    const placeholders = messageIds.map(() => "?").join(", ");
    const result = await c.env.DB.prepare(
      `SELECT id, message_id, filename, content_type, size, disposition, content_id
       FROM attachments WHERE message_id IN (${placeholders}) ORDER BY id`,
    )
      .bind(...messageIds)
      .all<Attachment>();
    attachments = result.results;
  }
  const attachmentsByMessage = new Map<number, Attachment[]>();
  for (const attachment of attachments) {
    const list = attachmentsByMessage.get(attachment.message_id) ?? [];
    list.push(attachment);
    attachmentsByMessage.set(attachment.message_id, list);
  }
  const enrichedMessages = messageRows.map((message) => ({
    ...message,
    attachments: attachmentsByMessage.get(message.id) ?? [],
  }));
  const threadRow = thread as { id: number } & Record<string, unknown>;
  const tagsByThread = await getTagsForThreads(c.env.DB, [threadRow.id]);
  return c.json({
    thread: {
      ...threadRow,
      tags: tagsByThread.get(threadRow.id) ?? [],
    },
    messages: enrichedMessages,
  });
});

api.get("/attachments/:id", async (c) => {
  const id = parsePositiveId(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid attachment" }, 400);
  const attachment = await c.env.DB.prepare(
    `SELECT filename, content_type, size, r2_key FROM attachments WHERE id = ?`,
  )
    .bind(id)
    .first<{ filename: string | null; content_type: string; size: number; r2_key: string }>();
  if (!attachment) return c.json({ error: "Attachment not found" }, 404);
  const object = await c.env.RAW.get(attachment.r2_key);
  if (!object) return c.json({ error: "Attachment file is unavailable" }, 404);

  const filename = attachment.filename || `attachment-${id}`;
  const headers = new Headers({
    "Content-Type": attachment.content_type || "application/octet-stream",
    "Content-Length": String(attachment.size),
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  return new Response(object.body, { headers });
});

api.post("/threads/bulk", async (c) => {
  const body = await c.req.json<{ ids?: unknown; action?: unknown }>();
  const ids = Array.isArray(body.ids)
    ? [...new Set(body.ids.filter((id) => Number.isInteger(id) && (id as number) > 0))]
    : [];
  if (ids.length === 0 || ids.length > 100) {
    return c.json({ error: "ids must contain 1-100 conversation ids" }, 400);
  }
  const updates: Record<string, string> = {
    read: "is_read = 1",
    unread: "is_read = 0",
    archive: "status = 'archived'",
    unarchive: "status = CASE status WHEN 'archived' THEN 'open' ELSE status END",
  };
  const update = typeof body.action === "string" && Object.hasOwn(updates, body.action)
    ? updates[body.action]
    : undefined;
  if (!update) return c.json({ error: "action must be read, unread, archive or unarchive" }, 400);

  const placeholders = ids.map(() => "?").join(", ");
  const result = await c.env.DB.prepare(
    `UPDATE threads SET ${update} WHERE id IN (${placeholders})`,
  )
    .bind(...ids)
    .run();
  return c.json({ ok: true, updated: Number(result.meta.changes ?? 0) });
});

api.post("/threads/:id/read", async (c) => {
  await c.env.DB.prepare("UPDATE threads SET is_read = 1 WHERE id = ?").bind(c.req.param("id")).run();
  return c.json({ ok: true });
});

api.post("/threads/:id/archive", async (c) => {
  await c.env.DB.prepare("UPDATE threads SET status = 'archived' WHERE id = ?")
    .bind(c.req.param("id"))
    .run();
  return c.json({ ok: true });
});

api.post("/threads/:id/unarchive", async (c) => {
  await c.env.DB.prepare("UPDATE threads SET status = 'open' WHERE id = ? AND status = 'archived'")
    .bind(c.req.param("id"))
    .run();
  return c.json({ ok: true });
});

api.post("/threads/:id/reply", async (c) => {
  const threadId = parsePositiveId(c.req.param("id"));
  if (threadId === null) return c.json({ error: "Invalid conversation" }, 400);

  let text = "";
  let attemptId = "";
  const attachments: OutboundAttachmentInput[] = [];
  if ((c.req.header("content-type") ?? "").includes("multipart/form-data")) {
    const form = await c.req.formData();
    const formText = form.get("text");
    const formAttempt = form.get("attempt_id");
    text = typeof formText === "string" ? formText : "";
    attemptId = typeof formAttempt === "string" ? formAttempt : "";
    for (const value of form.getAll("attachments")) {
      if (value instanceof File) {
        attachments.push({
          filename: value.name,
          contentType: value.type,
          disposition: "attachment",
          content: await value.arrayBuffer(),
        });
      }
    }
  } else {
    const body = await c.req.json<{
      text?: string;
      attempt_id?: string;
    }>();
    text = body.text ?? "";
    attemptId = body.attempt_id ?? "";
  }

  if (!text.trim() && attachments.length === 0) {
    return c.json({ error: "text is required" }, 400);
  }
  if (!attemptId || attemptId.length > 120 || !/^[a-zA-Z0-9_-]+$/.test(attemptId)) {
    return c.json({ error: "attempt_id is required" }, 400);
  }

  try {
    const result = await sendReplyAttempt(c.env, {
      attemptId,
      threadId,
      text,
      attachments,
    });
    if (result.status === "failed") return c.json(result, 502);
    if (result.status === "pending" || result.status === "sending") return c.json(result, 202);
    return c.json(result);
  } catch (error) {
    if (error instanceof AttachmentInputError) {
      return c.json({ error: error.message }, 400);
    }
    if (error instanceof ReplyIntentError) {
      if (error.status === 404) return c.json({ error: error.message }, 404);
      if (error.status === 409) return c.json({ error: error.message }, 409);
      if (error.status === 400) return c.json({ error: error.message }, 400);
    }
    throw error;
  }
});

api.get("/search", async (c) => {
  const q = c.req.query("q")?.trim();
  const mailboxId = c.req.query("mailbox_id");
  const rawTag = c.req.query("tag");
  let tag: string | null = null;
  if (rawTag !== undefined && rawTag.trim() !== "") {
    try {
      tag = normalizeTagName(rawTag);
    } catch (error) {
      return c.json(
        { error: error instanceof TagInputError ? error.message : "Invalid tag" },
        400,
      );
    }
  }
  if (!q) return c.json([]);
  const tagClause =
    tag !== null
      ? `AND EXISTS (
           SELECT 1 FROM thread_tags tt
           JOIN tags tg ON tg.id = tt.tag_id
           WHERE tt.thread_id = t.id AND tg.name = ?4 COLLATE NOCASE
         )`
      : "";
  const { results } = await c.env.DB.prepare(
    `SELECT DISTINCT t.*, m.address AS mailbox_address, m.color AS mailbox_color,
       COALESCE(
         latest_inbound.from_name,
         latest_inbound.from_address,
         CASE WHEN latest_message.direction = 'outbound'
           THEN 'To: ' || COALESCE(json_extract(latest_message.to_addresses, '$[0]'), '')
         END
       ) AS last_from,
       latest_inbound.from_address AS last_from_address,
       latest_message.direction AS last_message_direction
     FROM messages_fts f
     JOIN messages msg ON msg.id = f.rowid
     JOIN threads t ON t.id = msg.thread_id
     JOIN mailboxes m ON m.id = t.mailbox_id
     LEFT JOIN messages latest_message ON latest_message.id = (
       SELECT lm.id FROM messages lm WHERE lm.thread_id = t.id
       ORDER BY lm.created_at DESC, lm.id DESC LIMIT 1
     )
     LEFT JOIN messages latest_inbound ON latest_inbound.id = (
       SELECT li.id FROM messages li
       WHERE li.thread_id = t.id AND li.direction = 'inbound'
       ORDER BY li.created_at DESC, li.id DESC LIMIT 1
     )
     WHERE messages_fts MATCH ?1
       AND (?2 = 0 OR t.mailbox_id = ?2)
       AND (?3 = 0 OR t.is_read = 0)
       ${tagClause}
     ORDER BY t.last_message_at DESC LIMIT 50`,
  )
    .bind(q, mailboxId ?? 0, c.req.query("unread") === "1" ? 1 : 0, tag ?? "")
    .all<{ id: number } & Record<string, unknown>>();
  const tagsByThread = await getTagsForThreads(
    c.env.DB,
    results.map((row) => row.id),
  );
  return c.json(
    results.map((row) => ({
      ...row,
      tags: tagsByThread.get(row.id) ?? [],
    })),
  );
});

const THREAD_PAGE_SIZE = 50;

function parsePositiveId(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
