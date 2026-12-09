import { z } from 'zod';
import type { ListRow, ListSummaryRow, TodoRow } from './db';

/** `version` is int4: a larger If-Match value would fail in SQL (500) instead of getting 428. */
export const INT4_MAX = 2_147_483_647;

export interface PublicConfig {
  region: string;
  userPoolId: string;
  clientId: string;
  /** Base URL of the Cognito managed login, for example https://<prefix>.auth.<region>.amazoncognito.com */
  domain: string;
}

export const IdParamSchema = z.object({ id: z.uuid() });

export const ListIdParamSchema = z.object({ listId: z.uuid() });

export const TodoIdParamSchema = ListIdParamSchema.extend(IdParamSchema.shape);

export const ListBodySchema = z.object({ name: z.string().trim().min(1).max(100) });

const Title = z.string().trim().min(1).max(200);

export const CreateTodoSchema = z.object({ title: Title });

export const UpdateTodoSchema = z
  .object({ title: Title.optional(), completed: z.boolean().optional() })
  .refine((body) => body.title !== undefined || body.completed !== undefined, {
    message: 'Send at least one of title or completed.',
  });

export interface List {
  id: string;
  name: string;
  createdAt: string;
}

export interface ListSummary extends List {
  /** Username of who created the list */
  createdBy: string;
  /** TODOs not completed yet */
  openCount: number;
  totalCount: number;
}

export interface ListSummaries {
  items: ListSummary[];
}

export interface Todo {
  id: string;
  listId: string;
  title: string;
  completed: boolean;
  /** Also sent as the ETag, for example "3" */
  version: number;
  /** Username of who changed it last */
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface TodoPage {
  items: Todo[];
  /** Pass as `cursor` to get the next page; null on the last page */
  nextCursor: string | null;
}

export function toList(row: ListRow): List {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at.toISOString(),
  };
}

export function toListSummary(row: ListSummaryRow): ListSummary {
  return { ...toList(row), createdBy: row.created_by_name, openCount: row.open_count, totalCount: row.total_count };
}

export function toTodo(row: TodoRow): Todo {
  return {
    id: row.id,
    listId: row.list_id,
    title: row.title,
    completed: row.completed,
    version: row.version,
    updatedBy: row.updated_by_name,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
