import { entityId } from "../../shared/entity-ids.ts";

export interface TagsDataEnv {
  DB: D1Database;
}

export const MAX_TAG_LENGTH = 50;
export const MAX_TAGS_PER_CONVERSATION = 20;

export class TagInputError extends Error {
  readonly status: 400 | 404;

  constructor(message: string, status: 400 | 404 = 400) {
    super(message);
    this.name = "TagInputError";
    this.status = status;
  }
}

/** Normalize and validate a single tag name. */
export function normalizeTagName(raw: string): string {
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new TagInputError("Tag name contains invalid control characters");
  }
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed.length === 0) {
    throw new TagInputError("Tag name cannot be empty");
  }
  if (trimmed.length > MAX_TAG_LENGTH) {
    throw new TagInputError(`Tag name must be ${MAX_TAG_LENGTH} characters or fewer`);
  }
  return trimmed;
}

/** Normalize and case-insensitively deduplicate a list of tag names, preserving first casing. */
export function normalizeTagList(rawTags: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawTags) {
    const name = normalizeTagName(raw);
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(name);
  }
  if (normalized.length > MAX_TAGS_PER_CONVERSATION) {
    throw new TagInputError(
      `A conversation can have at most ${MAX_TAGS_PER_CONVERSATION} tags`,
    );
  }
  return normalized;
}

export interface WorkspaceTag {
  id: number;
  name: string;
  conversation_count: number;
}

export async function listWorkspaceTags(env: TagsDataEnv): Promise<WorkspaceTag[]> {
  const { results } = await env.DB.prepare(
    `SELECT tg.id, tg.name, COUNT(tt.thread_id) AS conversation_count
     FROM tags tg
     JOIN thread_tags tt ON tt.tag_id = tg.id
     JOIN threads t ON t.id = tt.thread_id
     WHERE t.status != 'archived'
     GROUP BY tg.id, tg.name
     ORDER BY tg.name COLLATE NOCASE`,
  ).all<{ id: number; name: string; conversation_count: number }>();

  return results.map((row) => ({
    id: row.id,
    name: row.name,
    conversation_count: Number(row.conversation_count ?? 0),
  }));
}

export async function listMcpTags(env: TagsDataEnv) {
  const { results } = await env.DB.prepare(
    `SELECT tg.name, COUNT(tt.thread_id) AS conversation_count
     FROM tags tg
     JOIN thread_tags tt ON tt.tag_id = tg.id
     GROUP BY tg.id, tg.name
     ORDER BY tg.name COLLATE NOCASE`,
  ).all<{ name: string; conversation_count: number }>();

  return {
    tags: results.map((row) => ({
      name: row.name,
      conversation_count: Number(row.conversation_count ?? 0),
    })),
  };
}

export async function getTagsForThreads(
  db: D1Database,
  threadIds: ReadonlyArray<number>,
): Promise<Map<number, string[]>> {
  const map = new Map<number, string[]>();
  if (threadIds.length === 0) return map;

  const uniqueIds = [...new Set(threadIds)];
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `SELECT tt.thread_id, tg.name
       FROM thread_tags tt
       JOIN tags tg ON tg.id = tt.tag_id
       WHERE tt.thread_id IN (${placeholders})
       ORDER BY tg.name COLLATE NOCASE`,
    )
    .bind(...uniqueIds)
    .all<{ thread_id: number; name: string }>();

  for (const row of results) {
    const list = map.get(row.thread_id) ?? [];
    list.push(row.name);
    map.set(row.thread_id, list);
  }
  return map;
}

export interface UpdateConversationTagsInput {
  add?: ReadonlyArray<string>;
  remove?: ReadonlyArray<string>;
  set?: ReadonlyArray<string>;
}

export async function updateConversationTags(
  env: TagsDataEnv,
  threadId: number,
  input: UpdateConversationTagsInput,
): Promise<{ conversation_id: string; tags: string[] }> {
  const hasSet = input.set !== undefined;
  const hasAdd = input.add !== undefined && input.add.length > 0;
  const hasRemove = input.remove !== undefined && input.remove.length > 0;

  if (hasSet && (hasAdd || hasRemove)) {
    throw new TagInputError("Cannot combine 'set' with 'add' or 'remove'");
  }
  if (!hasSet && !hasAdd && !hasRemove) {
    throw new TagInputError("Provide at least one of 'add', 'remove', or 'set'");
  }

  const thread = await env.DB.prepare("SELECT id FROM threads WHERE id = ?")
    .bind(threadId)
    .first<{ id: number }>();
  if (!thread) {
    throw new TagInputError("Conversation not found", 404);
  }

  if (hasSet) {
    const nextTags = normalizeTagList(input.set!);
    const statements: D1PreparedStatement[] = [
      env.DB.prepare("DELETE FROM thread_tags WHERE thread_id = ?").bind(threadId),
    ];
    for (const name of nextTags) {
      statements.push(
        env.DB.prepare(
          "INSERT INTO tags (name) VALUES (?) ON CONFLICT(name) DO NOTHING",
        ).bind(name),
      );
      statements.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO thread_tags (thread_id, tag_id)
           SELECT ?, id FROM tags WHERE name = ? COLLATE NOCASE`,
        ).bind(threadId, name),
      );
    }
    await env.DB.batch(statements);
  } else {
    const toAdd = hasAdd ? normalizeTagList(input.add!) : [];
    const toRemove = hasRemove ? normalizeTagList(input.remove!) : [];

    // Check resulting tag count limit before mutating.
    const existingMap = await getTagsForThreads(env.DB, [threadId]);
    const existing = existingMap.get(threadId) ?? [];
    const removeKeys = new Set(toRemove.map((t) => t.toLowerCase()));
    const resultingKeys = new Set(
      existing.map((t) => t.toLowerCase()).filter((key) => !removeKeys.has(key)),
    );
    for (const name of toAdd) {
      resultingKeys.add(name.toLowerCase());
    }
    if (resultingKeys.size > MAX_TAGS_PER_CONVERSATION) {
      throw new TagInputError(
        `A conversation can have at most ${MAX_TAGS_PER_CONVERSATION} tags`,
      );
    }

    const statements: D1PreparedStatement[] = [];
    for (const name of toRemove) {
      statements.push(
        env.DB.prepare(
          `DELETE FROM thread_tags
           WHERE thread_id = ?
             AND tag_id IN (SELECT id FROM tags WHERE name = ? COLLATE NOCASE)`,
        ).bind(threadId, name),
      );
    }
    for (const name of toAdd) {
      statements.push(
        env.DB.prepare(
          "INSERT INTO tags (name) VALUES (?) ON CONFLICT(name) DO NOTHING",
        ).bind(name),
      );
      statements.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO thread_tags (thread_id, tag_id)
           SELECT ?, id FROM tags WHERE name = ? COLLATE NOCASE`,
        ).bind(threadId, name),
      );
    }
    if (statements.length > 0) {
      await env.DB.batch(statements);
    }
  }

  const updatedMap = await getTagsForThreads(env.DB, [threadId]);
  return {
    conversation_id: entityId("conversation", threadId),
    tags: updatedMap.get(threadId) ?? [],
  };
}
