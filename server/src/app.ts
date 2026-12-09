import { zValidator } from '@hono/zod-validator';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { ConflictError, type ListSummaryRow, OutcomeUnknownError, UnavailableError } from './db';
import { log } from './log';
import {
  type AuthSettings,
  authUnavailable,
  type Env,
  limitBody,
  mountStatic,
  noStore,
  requireCaller,
  securityHeaders,
} from './middleware';
import { decodeCursor, encodeCursor, type ListRepository, type TodoRepository, type UserRepository } from './repository';

export interface AppOptions {
  users: UserRepository;
  lists: ListRepository;
  todos: TodoRepository;
  auth: AuthSettings;
  staticRoot: string;
  region: string;
}

export const DEFAULT_PAGE_SIZE = 50;
/** Largest page of TODOs; also caps how many lists GET /api/lists returns. */
const MAX_PAGE_SIZE = 100;

const validate = <Target extends 'json' | 'param' | 'query', T extends z.ZodType>(target: Target, schema: T) =>
  zValidator(target, schema, (result, c) => {
    if (!result.success) return badRequest(c, z.prettifyError(result.error));
  });

/** Shared by create and update: 200 is the todos.title varchar(200) limit. */
const Title = z.string().trim().min(1).max(200);

const JSON_CONTENT_TYPE = /^application\/([a-z-.]+\+)?json(;\s*[a-zA-Z0-9-]+=([^;]+))*$/i;

/** The json validator reads a body of any other Content-Type as {}: without this it answers 400 instead of 415. */
const jsonOnly: MiddlewareHandler = async (c, next) => {
  const type = c.req.header('content-type');
  if (type ? !JSON_CONTENT_TYPE.test(type) : c.req.raw.body !== null) {
    throw new HTTPException(415, { message: 'Unsupported Media Type' });
  }
  await next();
};

export function createApp(options: AppOptions): Hono<Env> {
  const { users, lists, todos, auth } = options;

  const app = new Hono<Env>();

  securityHeaders(app, options.region);

  app.use('/api/*', noStore);
  app.use('/api/*', limitBody);
  app.use('/api/lists/*', requireCaller(auth));

  // Settings the SPA needs to sign in. No authentication.
  app.get('/api/config', async (c) => {
    try {
      return c.json(await auth.publicConfig(), 200);
    } catch (error) {
      return authUnavailable(c, error);
    }
  });

  app.get('/api/lists', async (c) => {
    // shortcut: the first MAX_PAGE_SIZE lists only, no paging; page like the TODOs if you expect more.
    const rows = await lists.summaries(MAX_PAGE_SIZE);
    return c.json({ items: rows }, 200);
  });

  app.post('/api/lists', jsonOnly, validate('json', z.object({ name: z.string().trim().min(1).max(100) })), async (c) => {
    const { name } = c.req.valid('json');
    const caller = c.get('caller');
    await users.upsert(caller);
    const list: ListSummaryRow = {
      ...(await lists.create(name, caller)),
      created_by_name: caller.username,
      open_count: 0,
      total_count: 0,
    };
    return c.json(list, 201);
  });

  // Deletes its TODOs in batches first, then the list (not atomic).
  app.delete('/api/lists/:id', validate('param', z.object({ id: z.uuid() })), async (c) => {
    const result = await lists.delete(c.req.valid('param').id);
    if (result.kind === 'not-found') return notFound(c);
    return c.body(null, 204);
  });

  app.get(
    '/api/lists/:listId/todos',
    validate('param', z.object({ listId: z.uuid() })),
    validate(
      'query',
      z.object({
        limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
        cursor: z.string().max(512).optional(),
      }),
    ),
    async (c) => {
      const { listId } = c.req.valid('param');
      const { limit = DEFAULT_PAGE_SIZE, cursor } = c.req.valid('query');
      const after = cursor === undefined ? undefined : decodeCursor(cursor);
      if (cursor !== undefined && !after) {
        return badRequest(c, 'The cursor is not valid.');
      }
      // One extra row tells whether there is a next page.
      const rows = await todos.list(listId, limit + 1, after);
      // No rows: an empty list, or no list at all (404).
      if (rows.length === 0 && !(await lists.get(listId))) return notFound(c);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const next_cursor = rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null;
      return c.json({ items: page, next_cursor }, 200);
    },
  );

  app.post(
    '/api/lists/:listId/todos',
    validate('param', z.object({ listId: z.uuid() })),
    jsonOnly,
    validate('json', z.object({ title: Title })),
    async (c) => {
      const { listId } = c.req.valid('param');
      const { title } = c.req.valid('json');
      const caller = c.get('caller');
      await users.upsert(caller);
      const row = await todos.create(listId, title, caller);
      if (!row) return notFound(c);
      return c.json(row, 201);
    },
  );

  app.patch(
    '/api/lists/:listId/todos/:id',
    validate('param', z.object({ listId: z.uuid(), id: z.uuid() })),
    jsonOnly,
    validate(
      'json',
      z
        .object({ title: Title.optional(), completed: z.boolean().optional() })
        .refine((body) => body.title !== undefined || body.completed !== undefined, {
          message: 'Send at least one of title or completed.',
        }),
    ),
    async (c) => {
      const { listId, id } = c.req.valid('param');
      const caller = c.get('caller');
      await users.upsert(caller);
      const row = await todos.update(listId, id, c.req.valid('json'), caller);
      if (!row) return notFound(c);
      return c.json(row, 200);
    },
  );

  app.delete('/api/lists/:listId/todos/:id', validate('param', z.object({ listId: z.uuid(), id: z.uuid() })), async (c) => {
    const { listId, id } = c.req.valid('param');
    const result = await todos.delete(listId, id);
    if (result.kind === 'not-found') return notFound(c);
    return c.body(null, 204);
  });

  app.all('/api/*', (c) => notFound(c));

  // After the API routes, so the SPA's catch-all does not shadow them.
  mountStatic(app, options.staticRoot);

  app.notFound((c) => c.text('Not Found', 404));

  app.onError(respondToError);

  return app;
}

export function badRequest(c: Context, message: string) {
  return c.json({ error: 'bad_request', message }, 400);
}

export function notFound(c: Context) {
  return c.json({ error: 'not_found', message: 'Not found.' }, 404);
}

export function respondToError(error: Error, c: Context): Response {
  if (error instanceof ConflictError) {
    return c.json({ error: 'conflict', message: error.message }, 409);
  }
  if (error instanceof OutcomeUnknownError) {
    log('warn', 'database connection lost during a write', { error: String(error.cause) });
    return c.json(
      { error: 'outcome_unknown', message: 'The change may or may not have been saved. Reload and check.' },
      503,
    );
  }
  if (error instanceof UnavailableError) {
    if (error.reason === 'busy') {
      log('warn', 'no free database connection', { error: String(error.cause) });
      return c.json({ error: 'service_unavailable', message: 'The service is busy. Try again.' }, 503);
    }
    log('error', 'could not reach the database', { error: String(error.cause) });
    return c.json({ error: 'service_unavailable', message: 'The database is not reachable. Try again.' }, 503);
  }
  if (error instanceof HTTPException) return error.getResponse();
  log('error', 'unhandled error', { error: String(error), stack: error.stack });
  return c.json({ error: 'internal_error', message: 'Something went wrong.' }, 500);
}
