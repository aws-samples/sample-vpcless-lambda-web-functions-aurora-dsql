import { zValidator } from '@hono/zod-validator';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { ConflictError, OutcomeUnknownError, UnavailableError } from './db';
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
import {
  CreateTodoSchema,
  IdParamSchema,
  INT4_MAX,
  ListBodySchema,
  ListIdParamSchema,
  type Todo,
  TodoIdParamSchema,
  toList,
  toListSummary,
  toTodo,
  UpdateTodoSchema,
} from './schemas';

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

const validate = <Target extends 'json' | 'param' | 'query' | 'header', T extends z.ZodType>(target: Target, schema: T) =>
  zValidator(target, schema, (result, c) => {
    if (!result.success) return badRequest(c, z.prettifyError(result.error));
  });

// Optional so that a missing header reaches parseIfMatch and gets 428, not the validator's 400.
const ifMatchHeader = validate('header', z.object({ 'if-match': z.string().optional() }));

const PageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
  cursor: z.string().max(512).optional(),
});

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
    return c.json({ items: rows.map(toListSummary) }, 200);
  });

  app.post('/api/lists', jsonOnly, validate('json', ListBodySchema), async (c) => {
    const { name } = c.req.valid('json');
    const caller = c.get('caller');
    await users.upsert(caller);
    const list = toList(await lists.create(name, caller));
    return c.json({ ...list, createdBy: caller.username, openCount: 0, totalCount: 0 }, 201);
  });

  // Deletes its TODOs in batches first, then the list (not atomic).
  app.delete('/api/lists/:id', validate('param', IdParamSchema), async (c) => {
    const result = await lists.delete(c.req.valid('param').id);
    if (result.kind === 'not-found') return notFound(c);
    return c.body(null, 204);
  });

  app.get('/api/lists/:listId/todos', validate('param', ListIdParamSchema), validate('query', PageQuerySchema), async (c) => {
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
    const nextCursor = rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null;
    return c.json({ items: page.map(toTodo), nextCursor }, 200);
  });

  app.post(
    '/api/lists/:listId/todos',
    validate('param', ListIdParamSchema),
    jsonOnly,
    validate('json', CreateTodoSchema),
    async (c) => {
      const { listId } = c.req.valid('param');
      const { title } = c.req.valid('json');
      const caller = c.get('caller');
      await users.upsert(caller);
      const row = await todos.create(listId, title, caller);
      if (!row) return notFound(c);
      const todo = toTodo(row);
      return c.json(todo, 201, { ETag: etagOf(todo.version) });
    },
  );

  app.patch(
    '/api/lists/:listId/todos/:id',
    validate('param', TodoIdParamSchema),
    ifMatchHeader,
    jsonOnly,
    validate('json', UpdateTodoSchema),
    async (c) => {
      const expected = parseIfMatch(c.req.valid('header')['if-match']);
      if (expected === undefined) return preconditionRequired(c);
      const { listId, id } = c.req.valid('param');
      const caller = c.get('caller');
      await users.upsert(caller);
      const result = await todos.update(listId, id, expected, c.req.valid('json'), caller);
      if (result.kind === 'not-found') return notFound(c);
      if (result.kind === 'conflict') return versionConflict(c, toTodo(result.current));
      const todo = toTodo(result.row);
      return c.json(todo, 200, { ETag: etagOf(todo.version) });
    },
  );

  app.delete('/api/lists/:listId/todos/:id', validate('param', TodoIdParamSchema), ifMatchHeader, async (c) => {
    const expected = parseIfMatch(c.req.valid('header')['if-match']);
    if (expected === undefined) return preconditionRequired(c);
    const { listId, id } = c.req.valid('param');
    const result = await todos.delete(listId, id, expected);
    if (result.kind === 'not-found') return notFound(c);
    if (result.kind === 'conflict') return versionConflict(c, toTodo(result.current));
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

export function preconditionRequired(c: Context) {
  return c.json(
    { error: 'precondition_required', message: 'Send If-Match with the TODO version in quotes, for example "3".' },
    428,
  );
}

export function versionConflict(c: Context, current: Todo) {
  return c.json(
    { error: 'version_conflict', message: 'The version does not match. `current` is the latest.', current },
    409,
    { ETag: etagOf(current.version) },
  );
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

export function etagOf(version: number): string {
  return `"${version}"`;
}

/** Accepts only one strong ETag this API issued; `*` ("any version") would bypass the version check. */
export function parseIfMatch(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const match = /^"([1-9][0-9]{0,9})"$/.exec(header.trim());
  if (!match) return undefined;
  const version = Number(match[1]);
  return version <= INT4_MAX ? version : undefined;
}
