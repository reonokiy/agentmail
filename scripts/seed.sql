-- Local development seed data. Run: npm run db:seed:local
INSERT INTO domains (name, status, activated_at) VALUES
  ('yourdomain.com', 'active', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('otherdomain.com', 'active', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

INSERT INTO mailboxes (address, domain_id, color) VALUES
  ('support@yourdomain.com', 1, '#6366f1'),
  ('help@otherdomain.com', 2, '#10b981');

INSERT INTO threads (mailbox_id, subject, normalized_subject, snippet, is_read, message_count, last_message_at) VALUES
  (1, 'Refund request for order #1234', 'refund request for order #1234', 'Hi, I was charged twice for my subscription last week...', 0, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  (2, 'Cannot log in to my account', 'cannot log in to my account', 'I keep getting an invalid password error even after reset...', 1, 2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour'));

INSERT INTO messages (thread_id, message_id, direction, sent_by, from_address, from_name, to_addresses, subject, text_body) VALUES
  (1, '<seed-msg-1@example.com>', 'inbound', 'external', 'customer@example.com', 'Alice Customer', '["support@yourdomain.com"]', 'Refund request for order #1234', 'Hi, I was charged twice for my subscription last week. Could you check order #1234 and refund the duplicate charge? Thanks!'),
  (2, '<seed-msg-2@example.com>', 'inbound', 'external', 'bob@example.com', 'Bob User', '["help@otherdomain.com"]', 'Cannot log in to my account', 'I keep getting an invalid password error even after reset. My account email is bob@example.com.'),
  (2, '<seed-msg-3@example.com>', 'outbound', 'human', 'help@otherdomain.com', NULL, '["bob@example.com"]', 'Re: Cannot log in to my account', 'Hi Bob, sorry about that. Could you tell me roughly when you last logged in successfully?'),
  (2, '<seed-msg-4@example.com>', 'inbound', 'external', 'bob@example.com', 'Bob User', '["help@otherdomain.com"]', 'Re: Cannot log in to my account', 'Last Tuesday, I think. It broke after I changed my email.

On Thu, Aug 20, 2026 at 9:00 PM Product B Support <help@otherdomain.com> wrote:
> Hi Bob, sorry about that. Could you tell me roughly when you last
> logged in successfully?');
