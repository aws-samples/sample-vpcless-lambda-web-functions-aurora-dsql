import { z } from '@hono/zod-openapi';
import { sql } from 'kysely';
import type { Caller } from './middleware';
import { ConflictError, type Database, isForeignKeyViolation, type ListRow, type ListSummaryRow, type TodoRow } from './db';

/** TODOs removed per statement: well under Aurora DSQL's 3,000 rows per transaction. */
export const DELETE_BATCH_SIZE = 1_000;
export const DELETE_ATTEMPTS = 3;

export class ListRepository {
  constructor(private readonly db: Database) {}

  /** The first `limit` lists, then counts of only their TODOs. */
  summaries(limit: number): Promise<ListSummaryRow[]> {
    return this.db.statement('idempotent', async (k) => {
      // count is bigint, which pg returns as a string; ::int comes back as a number.
      const { rows } = await sql<ListSummaryRow>`
        SELECT l.id, l.name, l.created_by, l.created_at, u.display_name AS created_by_name,
               c.total_count, c.open_count
        FROM (SELECT id, name, created_by, created_at FROM lists ORDER BY created_at, id LIMIT ${limit}) AS l
        JOIN users AS u ON u.id = l.created_by
        CROSS JOIN LATERAL (
          SELECT count(*)::int AS total_count,
                 (count(*) FILTER (WHERE NOT completed))::int AS open_count
          FROM todos
          WHERE list_id = l.id
        ) AS c
        ORDER BY l.created_at, l.id
      `.execute(k);
      return rows;
    });
  }

  get(id: string): Promise<ListRow | undefined> {
    return this.db.statement('idempotent', async (k) => {
      const { rows } = await sql<ListRow>`
        SELECT id, name, created_by, created_at FROM lists WHERE id = ${id}
      `.execute(k);
      return rows[0];
    });
  }

  create(name: string, caller: Caller): Promise<ListRow> {
    return this.db.statement('not-idempotent', async (k) => {
      const { rows } = await sql<ListRow>`
        INSERT INTO lists (name, created_by) VALUES (${name}, ${caller.sub})
        RETURNING id, name, created_by, created_at
      `.execute(k);
      return firstRow(rows);
    });
  }

  /**
   * A TODO added meanwhile makes the list's DELETE fail on the foreign key, so the TODOs are cleared again, up to
   * DELETE_ATTEMPTS times (then 409).
   */
  async delete(id: string): Promise<{ kind: 'deleted' | 'not-found' }> {
    for (let attempt = 1; ; attempt++) {
      await this.deleteTodos(id);
      try {
        const { rows } = await this.db.statement('not-idempotent', (k) =>
          sql<{ id: string }>`DELETE FROM lists WHERE id = ${id} RETURNING id`.execute(k),
        );
        return { kind: rows.length > 0 ? 'deleted' : 'not-found' };
      } catch (error) {
        if (!isForeignKeyViolation(error, 'todos_list_id_fkey')) throw error;
        if (attempt >= DELETE_ATTEMPTS) throw new ConflictError(error);
      }
    }
  }

  private async deleteTodos(listId: string): Promise<void> {
    for (;;) {
      const { rows } = await this.db.statement('not-idempotent', (k) =>
        sql<{ id: string }>`
          DELETE FROM todos
          WHERE id IN (SELECT id FROM todos WHERE list_id = ${listId} LIMIT ${DELETE_BATCH_SIZE})
          RETURNING id
        `.execute(k),
      );
      if (rows.length < DELETE_BATCH_SIZE) return;
    }
  }
}

export interface PageAfter {
  createdAt: Date;
  id: string;
}

type Miss = { kind: 'conflict'; current: TodoRow } | { kind: 'not-found' };

type WrittenTodo = Omit<TodoRow, 'updated_by_name'>;

export class TodoRepository {
  constructor(private readonly db: Database) {}

  list(listId: string, limit: number, after?: PageAfter): Promise<TodoRow[]> {
    return this.db.statement('idempotent', async (k) => {
      const { rows } = after
        ? // `created_at >=` looks redundant but is the Index Cond: Aurora DSQL uses the row-value comparison only as a
          // Filter, so without it every page reads the index from its first entry.
          await sql<TodoRow>`
            SELECT t.id, t.list_id, t.title, t.completed, t.version, t.created_at, t.updated_at,
                   u.display_name AS updated_by_name
            FROM todos AS t
            JOIN users AS u ON u.id = t.updated_by
            WHERE t.list_id = ${listId} AND t.created_at >= ${after.createdAt}
              AND (t.created_at, t.id) > (${after.createdAt}, ${after.id})
            ORDER BY t.created_at, t.id
            LIMIT ${limit}
          `.execute(k)
        : await sql<TodoRow>`
            SELECT t.id, t.list_id, t.title, t.completed, t.version, t.created_at, t.updated_at,
                   u.display_name AS updated_by_name
            FROM todos AS t
            JOIN users AS u ON u.id = t.updated_by
            WHERE t.list_id = ${listId}
            ORDER BY t.created_at, t.id
            LIMIT ${limit}
          `.execute(k);
      return rows;
    });
  }

  get(listId: string, id: string): Promise<TodoRow | undefined> {
    return this.db.statement('idempotent', async (k) => {
      const { rows } = await sql<TodoRow>`
        SELECT t.id, t.list_id, t.title, t.completed, t.version, t.created_at, t.updated_at,
               u.display_name AS updated_by_name
        FROM todos AS t
        JOIN users AS u ON u.id = t.updated_by
        WHERE t.list_id = ${listId} AND t.id = ${id}
      `.execute(k);
      return rows[0];
    });
  }

  /** The foreign key `todos_list_id_fkey` (migrations/0003) is the list existence check, so a concurrent delete cannot slip past. */
  async create(listId: string, title: string, caller: Caller): Promise<TodoRow | undefined> {
    try {
      const { rows } = await this.db.statement('not-idempotent', (k) =>
        sql<WrittenTodo>`
          INSERT INTO todos (list_id, title, updated_by) VALUES (${listId}, ${title}, ${caller.sub})
          RETURNING id, list_id, title, completed, version, created_at, updated_at
        `.execute(k),
      );
      return { ...firstRow(rows), updated_by_name: caller.username };
    } catch (error) {
      if (isForeignKeyViolation(error, 'todos_list_id_fkey')) return undefined;
      throw error;
    }
  }

  async update(
    listId: string,
    id: string,
    expectedVersion: number,
    changes: { title?: string; completed?: boolean },
    caller: Caller,
  ): Promise<{ kind: 'changed'; row: TodoRow } | Miss> {
    // A field left out of the request is NULL here, and COALESCE keeps the stored value.
    const { rows } = await this.db.statement('not-idempotent', (k) =>
      sql<WrittenTodo>`
        UPDATE todos
        SET title = COALESCE(${changes.title ?? null}, title),
            completed = COALESCE(${changes.completed ?? null}, completed),
            version = version + 1,
            updated_by = ${caller.sub},
            updated_at = now()
        WHERE list_id = ${listId} AND id = ${id} AND version = ${expectedVersion}
        RETURNING id, list_id, title, completed, version, created_at, updated_at
      `.execute(k),
    );
    const row = rows[0];
    if (row) return { kind: 'changed', row: { ...row, updated_by_name: caller.username } };
    return this.explainMiss(listId, id);
  }

  async delete(listId: string, id: string, expectedVersion: number): Promise<{ kind: 'deleted' } | Miss> {
    const { rows } = await this.db.statement('not-idempotent', (k) =>
      sql<{ id: string }>`
        DELETE FROM todos WHERE list_id = ${listId} AND id = ${id} AND version = ${expectedVersion}
        RETURNING id
      `.execute(k),
    );
    if (rows.length > 0) return { kind: 'deleted' };
    return this.explainMiss(listId, id);
  }

  private async explainMiss(listId: string, id: string): Promise<Miss> {
    const current = await this.get(listId, id);
    return current ? { kind: 'conflict', current } : { kind: 'not-found' };
  }
}

function firstRow<T>(rows: T[]): T {
  const row = rows[0];
  if (!row) throw new Error('INSERT ... RETURNING returned no row');
  return row;
}

const CursorSchema = z.object({ t: z.iso.datetime(), id: z.uuid() });

export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ t: createdAt.toISOString(), id })).toString('base64url');
}

export function decodeCursor(cursor: string): PageAfter | undefined {
  try {
    const parsed = CursorSchema.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    if (!parsed.success) return undefined;
    return { createdAt: new Date(parsed.data.t), id: parsed.data.id };
  } catch {
    return undefined;
  }
}

export class UserRepository {
  constructor(private readonly db: Database) {}

  /**
   * Call before writing lists.created_by or todos.updated_by: both reference this row (foreign keys), so without it a
   * first-time user's write fails with 500.
   * NOT EXISTS skips the write when the row exists, so calling this before those writes adds no OCC conflicts
   * (`ON CONFLICT DO UPDATE ... WHERE` alone still got 40001 on a live cluster). DO NOTHING covers two first requests at once.
   */
  upsert(caller: Caller): Promise<void> {
    return this.db.statement('idempotent', async (k) => {
      await sql`
        INSERT INTO users (id, display_name)
        SELECT ${caller.sub}, ${caller.username}
        WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = ${caller.sub})
        ON CONFLICT (id) DO NOTHING
      `.execute(k);
    });
  }
}
