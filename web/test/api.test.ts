import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApi, failureKind, type Todo } from '../src/api';

const todo: Todo = {
  id: '3f8a2c1e-5b7d-4e9f-8a6b-1c2d3e4f5a6b',
  list_id: '7d1e9b2a-4c3f-4a8e-9b6d-2e5f1a0c3b4d',
  title: 'Buy milk',
  completed: false,
  updated_by_name: 'alice',
  created_at: '2026-11-13T00:00:00.000Z',
  updated_at: '2026-11-13T00:00:00.000Z',
};

afterEach(() => vi.unstubAllGlobals());

/** Records each request's Authorization and answers with `body` and `status`. */
function stubFetch(body: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit; authorization: string | null }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ url, init, authorization: headers.get('Authorization') });
    return new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return calls;
}

describe('access token', () => {
  it('sends the token as a Bearer header and reads it again on each call', async () => {
    const calls = stubFetch({ items: [] });
    let token = 'first';
    const api = createApi(() => token);
    await api.lists();
    token = 'refreshed';
    await api.lists();
    expect(calls.map((call) => call.authorization)).toEqual(['Bearer first', 'Bearer refreshed']);
  });
});

describe('TODO changes', () => {
  it('sends PATCH and DELETE of a TODO under its list', async () => {
    const api = createApi(() => 'token');
    const todoUrl = `/api/lists/${todo.list_id}/todos/${todo.id}`;

    const cases: Array<[string, string, () => Promise<unknown>, number]> = [
      ['PATCH', todoUrl, () => api.update(todo, { completed: true }), 200],
      ['DELETE', todoUrl, () => api.remove(todo), 204],
    ];
    for (const [method, url, run, status] of cases) {
      const calls = stubFetch(status === 204 ? undefined : todo, status);
      await run();
      expect(calls[0]?.url).toBe(url);
      expect(calls[0]?.init.method).toBe(method);
    }
  });
});

describe('conflict', () => {
  it('keeps a 409 conflict (OCC retries exhausted) as a plain ApiError', async () => {
    stubFetch({ error: 'conflict' }, 409);
    const api = createApi(() => 'token');
    // The UI shows "too many at once" for it.
    await expect(api.update(todo, { completed: true })).rejects.toMatchObject({ status: 409, code: 'conflict' });
    await expect(api.update(todo, { completed: true }).catch(failureKind)).resolves.toBe('contended');
  });
});
