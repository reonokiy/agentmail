import { decodeCursor, encodeCursor, entityId } from "../../shared/entity-ids.ts";
import { getTagsForThreads, normalizeTagName } from "./tags.ts";

export interface InboxDataEnv {
  DB: D1Database;
  WEB_APP_URL?: string;
}

export interface SearchConversationInput {
  inboxId?: number;
  status?: "open" | "archived" | "needs_human";
  unread?: boolean;
  tag?: string;
  query?: string;
  cursor?: string;
  limit: number;
}

interface ConversationRow {
  id: number;
  mailbox_id: number;
  mailbox_address: string;
  subject: string;
  snippet: string;
  status: "open" | "archived" | "needs_human";
  is_read: number;
  message_count: number;
  last_message_at: string;
  last_direction: "inbound" | "outbound" | null;
  correspondent: string | null;
}

export async function listInboxes(env: InboxDataEnv) {
  const { results } = await env.DB.prepare(
    `SELECT m.id, m.address,
       CASE WHEN d.status = 'active' THEN 1 ELSE 0 END AS can_send,
       (SELECT COUNT(*) FROM threads t
        WHERE t.mailbox_id = m.id AND t.is_read = 0 AND t.status != 'archived') AS unread_count
     FROM mailboxes m LEFT JOIN domains d ON d.id = m.domain_id
     ORDER BY m.address`,
  ).all<{
    id: number;
    address: string;
    can_send: number;
    unread_count: number;
  }>();

  return {
    inboxes: results.map((inbox) => ({
      id: entityId("inbox", inbox.id),
      address: inbox.address,
      unread_count: inbox.unread_count,
      can_send: inbox.can_send === 1,
    })),
  };
}

export async function searchConversations(env: InboxDataEnv, input: SearchConversationInput) {
  const conditions = ["t.status = ?"];
  const values: unknown[] = [input.status ?? "open"];

  if (input.inboxId !== undefined) {
    conditions.push("t.mailbox_id = ?");
    values.push(input.inboxId);
  }
  if (input.unread !== undefined) {
    conditions.push("t.is_read = ?");
    values.push(input.unread ? 0 : 1);
  }
  if (input.tag !== undefined) {
    const tag = normalizeTagName(input.tag);
    conditions.push(
      `EXISTS (
         SELECT 1 FROM thread_tags tt
         JOIN tags tg ON tg.id = tt.tag_id
         WHERE tt.thread_id = t.id AND tg.name = ? COLLATE NOCASE
       )`,
    );
    values.push(tag);
  }
  const query = input.query?.trim().toLowerCase();
  if (query) {
    const escaped = escapeLike(query);
    if (new TextEncoder().encode(escaped).byteLength > 46) {
      throw new ConversationInputError("Search query is too long; use fewer or shorter terms");
    }
    const pattern = `%${escaped}%`;
    conditions.push(
      `(lower(t.subject) LIKE ? ESCAPE '\\' OR lower(t.snippet) LIKE ? ESCAPE '\\' OR EXISTS (
         SELECT 1 FROM messages qm
         WHERE qm.thread_id = t.id
           AND (lower(substr(COALESCE(qm.text_body, ''), 1, 20000)) LIKE ? ESCAPE '\\'
             OR lower(qm.from_address) LIKE ? ESCAPE '\\')
       ))`,
    );
    values.push(pattern, pattern, pattern, pattern);
  }
  const cursor = decodeCursor(input.cursor);
  if (input.cursor && !cursor) throw new ConversationInputError("Invalid cursor");
  if (cursor) {
    conditions.push("(t.last_message_at < ? OR (t.last_message_at = ? AND t.id < ?))");
    values.push(cursor.lastMessageAt, cursor.lastMessageAt, cursor.id);
  }

  const { results } = await env.DB.prepare(
    `SELECT t.id, t.mailbox_id, m.address AS mailbox_address,
       t.subject, t.snippet, t.status, t.is_read, t.message_count, t.last_message_at,
       latest_message.direction AS last_direction,
       CASE
         WHEN latest_message.direction = 'outbound'
           THEN 'To: ' || COALESCE(json_extract(latest_message.to_addresses, '$[0]'), '')
         ELSE COALESCE(latest_message.from_name, latest_message.from_address)
       END AS correspondent
     FROM threads t
     JOIN mailboxes m ON m.id = t.mailbox_id
     LEFT JOIN messages latest_message ON latest_message.id = (
       SELECT lm.id FROM messages lm WHERE lm.thread_id = t.id
       ORDER BY lm.created_at DESC, lm.id DESC LIMIT 1
     )
     WHERE ${conditions.join(" AND ")}
     ORDER BY t.last_message_at DESC, t.id DESC
     LIMIT ?`,
  )
    .bind(...values, input.limit + 1)
    .all<ConversationRow>();

  const hasMore = results.length > input.limit;
  const page = results.slice(0, input.limit);
  const tagsByThread = await getTagsForThreads(
    env.DB,
    page.map((conversation) => conversation.id),
  );
  const last = page.at(-1);
  return {
    conversations: page.map((conversation) => ({
      id: entityId("conversation", conversation.id),
      inbox_id: entityId("inbox", conversation.mailbox_id),
      inbox_address: conversation.mailbox_address,
      subject: conversation.subject,
      snippet: conversation.snippet,
      correspondent: conversation.correspondent,
      status: conversation.status,
      unread: conversation.is_read === 0,
      tags: tagsByThread.get(conversation.id) ?? [],
      message_count: conversation.message_count,
      last_message_direction: conversation.last_direction,
      last_message_at: conversation.last_message_at,
    })),
    next_cursor:
      hasMore && last
        ? encodeCursor({ lastMessageAt: last.last_message_at, id: last.id })
        : null,
  };
}

export async function getConversation(env: InboxDataEnv, id: number, limit: number) {
  const thread = await env.DB.prepare(
    `SELECT t.id, t.mailbox_id, m.address AS mailbox_address, t.subject,
       t.status, t.is_read, t.message_count, t.last_message_at
     FROM threads t JOIN mailboxes m ON m.id = t.mailbox_id
     WHERE t.id = ?`,
  )
    .bind(id)
    .first<{
      id: number;
      mailbox_id: number;
      mailbox_address: string;
      subject: string;
      status: "open" | "archived" | "needs_human";
      is_read: number;
      message_count: number;
      last_message_at: string;
    }>();
  if (!thread) return null;

  const messageResult = await env.DB.prepare(
    `SELECT * FROM (
       SELECT id, direction, sent_by, from_address, from_name, to_addresses,
         subject, reply_to_addresses,
         substr(COALESCE(text_body, ''), 1, 20000) AS text_body,
         length(COALESCE(text_body, '')) > 20000 AS text_truncated, created_at
       FROM messages WHERE thread_id = ?
       ORDER BY created_at DESC, id DESC LIMIT ?
     ) ORDER BY created_at, id`,
  )
    .bind(id, limit)
    .all<{
      id: number;
      direction: "inbound" | "outbound";
      sent_by: "external" | "human" | "agent";
      from_address: string;
      from_name: string | null;
      to_addresses: string;
      subject: string;
      reply_to_addresses: string;
      text_body: string | null;
      text_truncated: number;
      created_at: string;
    }>();

  const messageIds = messageResult.results.map((message) => message.id);
  const attachmentsByMessage = new Map<number, Array<Record<string, unknown>>>();
  if (messageIds.length > 0) {
    const placeholders = messageIds.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      `SELECT id, message_id, filename, content_type, size, disposition
       FROM attachments WHERE message_id IN (${placeholders}) ORDER BY id`,
    )
      .bind(...messageIds)
      .all<{
        id: number;
        message_id: number;
        filename: string | null;
        content_type: string;
        size: number;
        disposition: string | null;
      }>();
    for (const attachment of results) {
      const list = attachmentsByMessage.get(attachment.message_id) ?? [];
      list.push({
        id: `attachment_${attachment.id}`,
        filename: attachment.filename,
        content_type: attachment.content_type,
        size: attachment.size,
        disposition: attachment.disposition,
      });
      attachmentsByMessage.set(attachment.message_id, list);
    }
  }

  const tagsByThread = await getTagsForThreads(env.DB, [thread.id]);
  const webOrigin = (env.WEB_APP_URL ?? "https://mailroom.example.com").replace(/\/$/, "");
  return {
    conversation: {
      id: entityId("conversation", thread.id),
      inbox_id: entityId("inbox", thread.mailbox_id),
      inbox_address: thread.mailbox_address,
      subject: thread.subject,
      status: thread.status,
      unread: thread.is_read === 0,
      tags: tagsByThread.get(thread.id) ?? [],
      message_count: thread.message_count,
      last_message_at: thread.last_message_at,
      web_url: `${webOrigin}/inbox/${thread.id}`,
    },
    messages: messageResult.results.map((message) => ({
      id: entityId("message", message.id),
      direction: message.direction,
      sent_by: message.sent_by,
      from: {
        address: message.from_address,
        name: message.from_name,
      },
      to: parseAddressList(message.to_addresses),
      reply_target:
        message.direction === "inbound"
          ? resolvedReplyTarget(message.reply_to_addresses, message.from_address)
          : [],
      subject: message.subject,
      text: message.text_body ?? "",
      text_truncated: message.text_truncated === 1,
      attachments: attachmentsByMessage.get(message.id) ?? [],
      created_at: message.created_at,
    })),
    messages_truncated: thread.message_count > messageResult.results.length,
  };
}

function parseAddressList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

function resolvedReplyTarget(raw: string, from: string): string[] {
  const replyTo = parseAddressList(raw);
  return replyTo.length > 0 ? replyTo : [from];
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export class ConversationInputError extends Error {}
