export interface Mailbox {
  id: number;
  address: string;
  color: string;
  unread_count: number;
  /** True once any inbound message has arrived, i.e. routing is known to work. */
  has_received: boolean;
}

export interface GeneralSettings {
  browser_notifications_enabled: boolean;
  browser_notifications_configured: boolean;
  push_subscription_count: number;
  vapid_public_key: string | null;
}

export interface BrowserPushSubscription {
  endpoint: string;
  expirationTime: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface Tag {
  id: number;
  name: string;
  conversation_count: number;
}

export interface ThreadSummary {
  id: number;
  mailbox_id: number;
  mailbox_address: string;
  mailbox_color: string;
  subject: string;
  snippet: string;
  status: "open" | "archived" | "needs_human";
  is_read: number;
  message_count: number;
  last_message_direction: "inbound" | "outbound";
  last_message_at: string;
  last_from: string | null;
  last_from_address: string | null;
  tags: string[];
}

export interface Attachment {
  id: number;
  message_id: number;
  filename: string | null;
  content_type: string;
  size: number;
  disposition: "attachment" | "inline" | null;
  content_id: string | null;
}

export interface Message {
  id: number;
  thread_id: number;
  direction: "inbound" | "outbound";
  sent_by: "external" | "human" | "agent";
  from_address: string;
  from_name: string | null;
  to_addresses: string;
  reply_to_addresses: string;
  subject: string;
  text_body: string | null;
  html_body: string | null;
  is_auto_submitted: number;
  created_at: string;
  attachments: Attachment[];
}

export interface ThreadDetail {
  thread: ThreadSummary;
  messages: Message[];
}

export type ReplyAttemptStatus = "pending" | "sending" | "sent" | "failed";

export interface ReplyAttemptResult {
  ok: boolean;
  attempt_id: string;
  status: ReplyAttemptStatus;
  message_id: string | null;
  error?: string;
}

export interface ComposeAttemptResult extends ReplyAttemptResult {
  conversation_id: number | null;
}
