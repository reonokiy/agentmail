import PostalMime, { type Attachment, type Email } from "postal-mime";
import { splitQuotedTail } from "../../shared/quote";
import { notifyNewEmail } from "../notifications/push";
import {
  addressOf,
  addressesOf,
  attachmentBytes,
  hasReplyPrefix,
  isAutoSubmitted,
  normalizeSubject,
  rawFingerprint,
} from "./rules";

export async function receiveEmail(
  message: ForwardableEmailMessage,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  const recipient = message.to.trim().toLowerCase();
  const mailbox = await ensureMailbox(env, recipient);
  if (!mailbox) {
    message.setReject("Invalid recipient address");
    return;
  }

  const rawBuffer = await new Response(message.raw).arrayBuffer();
  const fingerprint = await rawFingerprint(rawBuffer);
  const parsed = await PostalMime.parse(rawBuffer);
  const messageId = parsed.messageId ?? `<raw-${fingerprint}@mailroom.invalid>`;

  const duplicate = await env.DB.prepare(
    "SELECT id FROM messages WHERE message_id = ?",
  )
    .bind(messageId)
    .first<{ id: number }>();
  if (duplicate) return;

  const rawKey = `raw/${mailbox.id}/${fingerprint}.eml`;
  await env.RAW.put(rawKey, rawBuffer, {
    httpMetadata: { contentType: "message/rfc822" },
  });

  const subject = parsed.subject ?? "";
  const textBody = parsed.text ?? htmlToText(parsed.html ?? "");
  const referencesIds = extractMessageIds(parsed);
  const sender = addressOf(parsed.from);
  const existingThreadId = await resolveThread(
    env,
    mailbox.id,
    subject,
    referencesIds,
    sender,
  );
  const now = new Date().toISOString();
  const snippet = splitQuotedTail(textBody).main.replace(/\s+/g, " ").trim().slice(0, 140);

  const stored = existingThreadId === null
    ? await storeNewConversation(env, {
        mailboxId: mailbox.id,
        messageId,
        parsed,
        subject,
        textBody,
        rawKey,
        snippet,
        now,
      })
    : await appendToConversation(env, {
        threadId: existingThreadId,
        messageId,
        parsed,
        subject,
        textBody,
        rawKey,
        snippet,
        now,
      });

  await storeAttachments(env, mailbox.id, stored.messageId, parsed.attachments);

  const forwardTargets = (env.FORWARD_TO_EMAIL ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value && value !== recipient);
  for (const target of forwardTargets) {
    try {
      await message.forward(target);
    } catch (error) {
      console.error("Email forwarding failed", {
        target,
        threadId: stored.threadId,
        messageId: stored.messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  ctx.waitUntil(
    notifyNewEmail(env, {
      threadId: stored.threadId,
      senderName: parsed.from && "name" in parsed.from ? parsed.from.name : null,
      senderAddress: sender || "unknown",
      subject,
    }).catch((error) => console.error("Browser notification task failed", error)),
  );
}

async function ensureMailbox(
  env: Env,
  address: string,
): Promise<{ id: number } | null> {
  const existing = await env.DB.prepare("SELECT id FROM mailboxes WHERE address = ?")
    .bind(address)
    .first<{ id: number }>();
  if (existing) return existing;

  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return null;
  const domainName = address.slice(at + 1);

  await env.DB.prepare(
    `INSERT OR IGNORE INTO domains (name, status, activated_at)
     VALUES (?, 'active', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
  )
    .bind(domainName)
    .run();

  const domain = await env.DB.prepare("SELECT id FROM domains WHERE name = ?")
    .bind(domainName)
    .first<{ id: number }>();
  if (!domain) return null;

  await env.DB.prepare(
    "INSERT OR IGNORE INTO mailboxes (address, domain_id) VALUES (?, ?)",
  )
    .bind(address, domain.id)
    .run();

  return env.DB.prepare("SELECT id FROM mailboxes WHERE address = ?")
    .bind(address)
    .first<{ id: number }>();
}

async function resolveThread(
  env: Env,
  mailboxId: number,
  subject: string,
  referencesIds: string[],
  sender: string,
): Promise<number | null> {
  if (referencesIds.length > 0) {
    const placeholders = referencesIds.map(() => "?").join(", ");
    const byHeader = await env.DB.prepare(
      `SELECT msg.thread_id AS id FROM messages msg
       JOIN threads t ON t.id = msg.thread_id
       WHERE t.mailbox_id = ? AND msg.message_id IN (${placeholders})
       ORDER BY msg.created_at DESC LIMIT 1`,
    )
      .bind(mailboxId, ...referencesIds)
      .first<{ id: number }>();
    if (byHeader) return byHeader.id;
  }

  const normalized = normalizeSubject(subject);
  if (!normalized || !sender || !hasReplyPrefix(subject)) return null;
  const bySubjectAndSender = await env.DB.prepare(
    `SELECT t.id FROM threads t
     WHERE t.mailbox_id = ? AND t.normalized_subject = ?
       AND t.last_message_at > datetime('now', '-2 days')
       AND EXISTS (
         SELECT 1 FROM messages msg
         WHERE msg.thread_id = t.id AND msg.direction = 'inbound'
           AND lower(msg.from_address) = ?
       )
     ORDER BY t.last_message_at DESC LIMIT 1`,
  )
    .bind(mailboxId, normalized, sender)
    .first<{ id: number }>();
  return bySubjectAndSender?.id ?? null;
}

async function appendToConversation(
  env: Env,
  args: StoredMessageInput & { threadId: number; snippet: string },
): Promise<{ threadId: number; messageId: number }> {
  const results = await env.DB.batch([
    insertMessage(env, args.threadId, args),
    env.DB.prepare(
      `UPDATE threads
       SET snippet = ?, status = 'open', is_read = 0,
           message_count = message_count + 1, last_message_at = ?
       WHERE id = ?`,
    ).bind(args.snippet, args.now, args.threadId),
  ]);
  const messageId = Number(results[0].meta.last_row_id);
  if (!messageId) throw new Error("Inbound message was not stored");
  return { threadId: args.threadId, messageId };
}

async function storeNewConversation(
  env: Env,
  args: StoredMessageInput & { mailboxId: number; snippet: string },
): Promise<{ threadId: number; messageId: number }> {
  const thread = await env.DB.prepare(
    `INSERT INTO threads (mailbox_id, subject, normalized_subject, snippet, message_count, last_message_at)
     VALUES (?, ?, ?, ?, 1, ?) RETURNING id`,
  )
    .bind(args.mailboxId, args.subject, normalizeSubject(args.subject), args.snippet, args.now)
    .first<{ id: number }>();
  if (!thread) throw new Error("Conversation was not created");

  try {
    const result = await insertMessage(env, thread.id, args).run();
    const messageId = Number(result.meta.last_row_id);
    if (!messageId) throw new Error("Inbound message was not stored");
    return { threadId: thread.id, messageId };
  } catch (error) {
    await env.DB.prepare("DELETE FROM threads WHERE id = ? AND message_count = 1")
      .bind(thread.id)
      .run();
    throw error;
  }
}

interface StoredMessageInput {
  messageId: string;
  parsed: Email;
  subject: string;
  textBody: string;
  rawKey: string;
  now: string;
}

function insertMessage(env: Env, threadId: number, args: StoredMessageInput) {
  const { parsed } = args;
  const fromName = parsed.from && "name" in parsed.from ? parsed.from.name : null;
  return env.DB.prepare(
    `INSERT INTO messages
       (thread_id, message_id, in_reply_to, references_ids, direction, sent_by,
        from_address, from_name, to_addresses, cc_addresses, reply_to_addresses,
        subject, text_body, html_body, raw_key, is_auto_submitted, created_at)
     VALUES (?, ?, ?, ?, 'inbound', 'external', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    threadId,
    args.messageId,
    parsed.inReplyTo ?? null,
    JSON.stringify(extractMessageIds(parsed)),
    addressOf(parsed.from) || "unknown",
    fromName,
    JSON.stringify(addressesOf(parsed.to)),
    JSON.stringify(addressesOf(parsed.cc)),
    JSON.stringify(addressesOf(parsed.replyTo)),
    args.subject,
    args.textBody,
    parsed.html ?? null,
    args.rawKey,
    isAutoSubmitted(parsed) ? 1 : 0,
    args.now,
  );
}

async function storeAttachments(
  env: Env,
  mailboxId: number,
  messageId: number,
  attachments: Attachment[],
): Promise<void> {
  if (attachments.length === 0) return;
  const statements: D1PreparedStatement[] = [];

  for (const [index, attachment] of attachments.entries()) {
    const bytes = attachmentBytes(attachment.content);
    const r2Key = `attachments/${mailboxId}/${messageId}/${index}-${crypto.randomUUID()}`;
    await env.RAW.put(r2Key, bytes, {
      httpMetadata: { contentType: attachment.mimeType || "application/octet-stream" },
    });
    statements.push(
      env.DB.prepare(
        `INSERT INTO attachments
           (message_id, filename, content_type, size, disposition, content_id, r2_key)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        messageId,
        attachment.filename,
        attachment.mimeType || "application/octet-stream",
        bytes.byteLength,
        attachment.disposition,
        attachment.contentId ?? null,
        r2Key,
      ),
    );
  }

  await env.DB.batch(statements);
}

function extractMessageIds(parsed: Email): string[] {
  const raw = `${parsed.inReplyTo ?? ""} ${parsed.references ?? ""}`;
  return [...new Set(raw.match(/<[^<>\s]+>/g) ?? [])];
}

function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

export { normalizeSubject } from "./rules";
