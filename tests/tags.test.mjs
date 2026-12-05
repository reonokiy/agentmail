import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  listMcpTags,
  listWorkspaceTags,
  MAX_TAGS_PER_CONVERSATION,
  normalizeTagList,
  normalizeTagName,
  TagInputError,
  updateConversationTags,
} from "../src/worker/inbox/tags.ts";
import {
  getConversation,
  searchConversations,
} from "../src/worker/inbox/conversations.ts";

class SqliteD1Statement {
  constructor(database, sql, args = []) {
    this.database = database;
    this.sql = sql;
    this.args = args;
  }

  bind(...args) {
    return new SqliteD1Statement(this.database, this.sql, args);
  }

  async first() {
    return this.database.prepare(this.sql).get(...this.args) ?? null;
  }

  async all() {
    return { results: this.database.prepare(this.sql).all(...this.args) };
  }

  async run() {
    const result = this.database.prepare(this.sql).run(...this.args);
    return {
      success: true,
      meta: {
        changes: Number(result.changes),
        last_row_id: Number(result.lastInsertRowid),
      },
    };
  }
}

class SqliteD1 {
  constructor(database) {
    this.database = database;
  }

  prepare(sql) {
    return new SqliteD1Statement(this.database, sql);
  }

  async batch(statements) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.database.exec("COMMIT");
      return results;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

function makeFixture() {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  for (const filename of readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    database.exec(readFileSync(`migrations/${filename}`, "utf8"));
  }

  database.exec(`
    INSERT INTO domains (id, name, status) VALUES (1, 'example.com', 'active');
    INSERT INTO mailboxes (id, address, domain_id) VALUES
      (1, 'support@example.com', 1);
    INSERT INTO threads
      (id, mailbox_id, subject, normalized_subject, snippet, status, is_read, message_count, last_message_at)
    VALUES
      (10, 1, 'Billing question', 'billing question', 'Need invoice', 'open', 0, 1, '2026-09-02T00:00:00.000Z'),
      (11, 1, 'Partnership', 'partnership', 'Want to partner', 'open', 1, 1, '2026-09-01T00:00:00.000Z'),
      (12, 1, 'Old ticket', 'old ticket', 'Resolved', 'archived', 1, 1, '2026-08-01T00:00:00.000Z');
    INSERT INTO messages
      (id, thread_id, message_id, direction, from_address, subject, text_body, raw_key)
    VALUES
      (100, 10, '<m1@example.com>', 'inbound', 'alice@example.net', 'Billing question', 'Need invoice', 'raw/1/100.eml'),
      (101, 11, '<m2@example.com>', 'inbound', 'bob@example.net', 'Partnership', 'Want to partner', 'raw/1/101.eml'),
      (102, 12, '<m3@example.com>', 'inbound', 'carol@example.net', 'Old ticket', 'Resolved', 'raw/1/102.eml');
  `);

  return {
    database,
    env: {
      DB: new SqliteD1(database),
      WEB_APP_URL: "https://mail.example.com",
    },
  };
}

test("normalizeTagName trims, collapses spaces, and rejects invalid inputs", () => {
  assert.equal(normalizeTagName("  vip   customer "), "vip customer");
  assert.throws(() => normalizeTagName("   "), TagInputError);
  assert.throws(() => normalizeTagName("a".repeat(51)), TagInputError);
  assert.throws(() => normalizeTagName("bad\ntag"), TagInputError);
});

test("normalizeTagList deduplicates case-insensitively", () => {
  assert.deepEqual(normalizeTagList(["VIP", "billing", "vip"]), ["VIP", "billing"]);
});

test("updateConversationTags adds, removes, and replaces tags idempotently", async () => {
  const { env } = makeFixture();

  const added = await updateConversationTags(env, 10, {
    add: ["billing", "VIP"],
  });
  assert.equal(added.conversation_id, "conversation_10");
  assert.deepEqual(added.tags, ["billing", "VIP"]);

  // Adding again with different casing is idempotent and preserves original tag casing.
  const addedAgain = await updateConversationTags(env, 10, {
    add: ["vip", "urgent"],
  });
  assert.deepEqual(addedAgain.tags, ["billing", "urgent", "VIP"]);

  // Add and remove in one call.
  const updated = await updateConversationTags(env, 10, {
    add: ["follow-up"],
    remove: ["URGENT"],
  });
  assert.deepEqual(updated.tags, ["billing", "follow-up", "VIP"]);

  // Replace all tags with set.
  const replaced = await updateConversationTags(env, 10, {
    set: ["invoice"],
  });
  assert.deepEqual(replaced.tags, ["invoice"]);

  // Clear all tags with empty set.
  const cleared = await updateConversationTags(env, 10, { set: [] });
  assert.deepEqual(cleared.tags, []);
});

test("updateConversationTags validates arguments, missing conversation, and tag limits", async () => {
  const { env } = makeFixture();

  await assert.rejects(
    () => updateConversationTags(env, 10, { add: ["a"], set: ["b"] }),
    TagInputError,
  );
  await assert.rejects(
    () => updateConversationTags(env, 10, {}),
    TagInputError,
  );
  await assert.rejects(
    () => updateConversationTags(env, 999, { add: ["a"] }),
    (error) => error instanceof TagInputError && error.status === 404,
  );

  const many = Array.from({ length: MAX_TAGS_PER_CONVERSATION }, (_, i) => `tag-${i}`);
  await updateConversationTags(env, 10, { set: many });
  await assert.rejects(
    () => updateConversationTags(env, 10, { add: ["one-too-many"] }),
    TagInputError,
  );
});

test("listMcpTags, listWorkspaceTags, searchConversations, and getConversation reflect tags", async () => {
  const { env } = makeFixture();

  await updateConversationTags(env, 10, { add: ["billing", "VIP"] });
  await updateConversationTags(env, 11, { add: ["vip", "sales"] });
  await updateConversationTags(env, 12, { add: ["billing"] });

  // MCP tag list counts all conversations (including archived).
  const mcpTags = await listMcpTags(env);
  assert.deepEqual(mcpTags.tags, [
    { name: "billing", conversation_count: 2 },
    { name: "sales", conversation_count: 1 },
    { name: "VIP", conversation_count: 2 },
  ]);

  // Workspace tag list (web sidebar) counts non-archived conversations.
  const webTags = await listWorkspaceTags(env);
  assert.deepEqual(
    webTags.map(({ name, conversation_count }) => ({ name, conversation_count })),
    [
      { name: "billing", conversation_count: 1 },
      { name: "sales", conversation_count: 1 },
      { name: "VIP", conversation_count: 2 },
    ],
  );

  // searchConversations filters by tag case-insensitively and returns tags.
  const filtered = await searchConversations(env, { tag: "vip", limit: 25 });
  assert.equal(filtered.conversations.length, 2);
  assert.deepEqual(filtered.conversations[0].tags, ["billing", "VIP"]);
  assert.deepEqual(filtered.conversations[1].tags, ["sales", "VIP"]);

  const billingOnly = await searchConversations(env, { tag: "BILLING", limit: 25 });
  assert.equal(billingOnly.conversations.length, 1);
  assert.equal(billingOnly.conversations[0].id, "conversation_10");

  // getConversation includes tags.
  const detail = await getConversation(env, 10, 30);
  assert.ok(detail);
  assert.deepEqual(detail.conversation.tags, ["billing", "VIP"]);
});
