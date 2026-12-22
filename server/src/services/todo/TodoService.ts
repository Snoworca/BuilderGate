// FR-TODO-001: the server's one to-do list. Ids are absolute and never reused; entries form at most
// three levels (category, item, sub-item). The panel, REST and MCP all go through here.
import fs from 'node:fs/promises';
import path from 'node:path';
import { publishStoreAtomically } from '../../utils/atomicStoreWrite.js';

/** AC-7: who added an entry — the user from the panel, or a session over MCP (MCP when unbound). */
export type TodoAuthor =
  | { kind: 'user' }
  | { kind: 'session'; sessionKey: string | null; name: string };

export interface TodoItem {
  id: number;
  /** null for a category. */
  parentId: number | null;
  title: string;
  detail: string;
  done: boolean;
  /** FR-TODO-010: being worked on; never true together with done. */
  inProgress: boolean;
  author: TodoAuthor;
  createdAt: string;
  updatedAt: string;
}

export interface TodoAddInput {
  parentId?: number | null;
  title: string;
  detail?: string;
  /** Defaults to the user. */
  author?: TodoAuthor;
}

export interface TodoUpdateInput {
  title?: string;
  detail?: string;
  done?: boolean;
  inProgress?: boolean;
}

/** FR-TODO-006: the new parent (null: a category), and the sibling to go before (null: the end). */
export interface TodoMoveInput {
  parentId: number | null;
  beforeId: number | null;
}

export type TodoValidationReason = 'title' | 'detail' | 'depth' | 'done' | 'inProgress' | 'position';

export class TodoValidationError extends Error {
  constructor(readonly reason: TodoValidationReason, message = `invalid to-do ${reason}`) {
    super(message);
    this.name = 'TodoValidationError';
  }
}

export class TodoNotFoundError extends Error {
  constructor(readonly id: number) {
    super(`to-do not found: ${id}`);
    this.name = 'TodoNotFoundError';
  }
}

/** AC-3: category, item, sub-item. */
export const TODO_MAX_DEPTH = 3;
/** Addresses of links in the title included. @req FR-TODO-011 AC-6 */
export const TODO_TITLE_MAX = 500;
export const TODO_DETAIL_MAX = 20_000;

interface TodoFile {
  version: 1;
  nextId: number;
  items: TodoItem[];
}

export interface TodoServiceOptions {
  dataPath?: string;
  /** AC-5: called after every change, to tell the browsers. */
  onChange?: () => void;
  now?: () => Date;
  /** AC-6: writes the whole file; defaults to an atomic replace. */
  writeStore?: (filePath: string, contents: string) => Promise<void>;
  /** AC-6: a write failed; the change stays in memory and is written again later. */
  onPersistError?: (error: unknown) => void;
  retryDelayMs?: number;
}

const DEFAULT_RETRY_DELAY_MS = 2_000;

export class TodoService {
  private readonly dataFilePath: string;
  private readonly onChange: () => void;
  private readonly now: () => Date;
  private readonly writeStore: (filePath: string, contents: string) => Promise<void>;
  private readonly onPersistError: (error: unknown) => void;
  private readonly retryDelayMs: number;
  private file: TodoFile = { version: 1, nextId: 1, items: [] };
  /** AC-6: the file on disk is behind memory. */
  private dirty = false;
  private writing: Promise<void> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(options: TodoServiceOptions = {}) {
    this.dataFilePath = path.resolve(options.dataPath ?? './data/todos.json');
    this.onChange = options.onChange ?? (() => undefined);
    this.now = options.now ?? (() => new Date());
    this.writeStore = options.writeStore ?? ((filePath, contents) => publishStoreAtomically(filePath, contents, { ensureDirectory: true }));
    this.onPersistError = options.onPersistError ?? ((error) => console.error('[Todo] Failed to save the to-do list; will retry:', error));
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  }

  async initialize(): Promise<void> {
    this.file = await this.load();
  }

  list(): TodoItem[] {
    return this.file.items.map((item) => ({ ...item, author: { ...item.author } }));
  }

  async add(input: TodoAddInput): Promise<TodoItem> {
    const parentId = input.parentId ?? null;
    if (parentId !== null && this.depthOf(this.find(parentId)) >= TODO_MAX_DEPTH) throw new TodoValidationError('depth');
    const at = this.now().toISOString();
    const item: TodoItem = {
      id: this.file.nextId,
      parentId,
      title: validTitle(input.title),
      detail: validDetail(input.detail ?? ''),
      done: false,
      inProgress: false,
      author: input.author ?? { kind: 'user' },
      createdAt: at,
      updatedAt: at,
    };
    this.file = { ...this.file, nextId: item.id + 1, items: [...this.file.items, item] };
    await this.commit();
    return { ...item };
  }

  async update(id: number, input: TodoUpdateInput): Promise<TodoItem> {
    const current = this.find(id);
    const next: TodoItem = {
      ...current,
      ...(input.title !== undefined ? { title: validTitle(input.title) } : {}),
      ...(input.detail !== undefined ? { detail: validDetail(input.detail) } : {}),
      ...validState(current, input),
      updatedAt: this.now().toISOString(),
    };
    this.file = { ...this.file, items: this.file.items.map((item) => (item.id === id ? next : item)) };
    await this.commit();
    return { ...next };
  }

  /**
   * FR-TODO-006 AC-1/AC-4: the list's order is the order of `items`; siblings keep their relative order.
   * The entry takes its subtree along.
   */
  async move(id: number, input: TodoMoveInput): Promise<TodoItem> {
    const current = this.find(id);
    const parentId = input.parentId ?? null;
    const beforeId = input.beforeId ?? null;
    if (parentId !== null) {
      const parent = this.find(parentId);
      for (let at: TodoItem | undefined = parent; at; at = at.parentId === null ? undefined : this.find(at.parentId)) {
        if (at.id === id) throw new TodoValidationError('position');
      }
      if (this.depthOf(parent) + this.heightOf(current) > TODO_MAX_DEPTH) throw new TodoValidationError('depth');
    } else if (this.heightOf(current) > TODO_MAX_DEPTH) {
      throw new TodoValidationError('depth');
    }
    if (beforeId !== null && (beforeId === id || this.find(beforeId).parentId !== parentId)) throw new TodoValidationError('position');
    const next: TodoItem = { ...current, parentId, updatedAt: this.now().toISOString() };
    const rest = this.file.items.filter((item) => item.id !== id);
    const at = beforeId === null ? rest.length : rest.findIndex((item) => item.id === beforeId);
    this.file = { ...this.file, items: [...rest.slice(0, at), next, ...rest.slice(at)] };
    await this.commit();
    return { ...next, author: { ...next.author } };
  }

  /** AC-4: removes the entry and everything under it; answers the removed ids. */
  async remove(id: number): Promise<number[]> {
    this.find(id);
    const removed = new Set([id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const item of this.file.items) {
        if (item.parentId !== null && removed.has(item.parentId) && !removed.has(item.id)) {
          removed.add(item.id);
          grew = true;
        }
      }
    }
    this.file = { ...this.file, items: this.file.items.filter((item) => !removed.has(item.id)) };
    await this.commit();
    return [...removed];
  }

  private find(id: number): TodoItem {
    const item = this.file.items.find((entry) => entry.id === id);
    if (!item) throw new TodoNotFoundError(id);
    return item;
  }

  /** 1 for an entry with nothing under it. */
  private heightOf(item: TodoItem): number {
    let height = 1;
    for (const child of this.file.items) {
      if (child.parentId === item.id) height = Math.max(height, 1 + this.heightOf(child));
    }
    return height;
  }

  /** 1 for a category. */
  private depthOf(item: TodoItem): number {
    let depth = 1;
    for (let parent = item.parentId; parent !== null; depth += 1) {
      parent = this.file.items.find((entry) => entry.id === parent)?.parentId ?? null;
    }
    return depth;
  }

  /** AC-6: waits until everything in memory is on disk (one more attempt after a failure). */
  async flush(): Promise<void> {
    if (this.writing) await this.writing;
    if (this.dirty) await this.startWriting();
  }

  private async commit(): Promise<void> {
    this.dirty = true;
    if (!this.writing) void this.startWriting();
    this.onChange();
  }

  /** AC-6: one writer at a time; changes made meanwhile are written together as the latest state. */
  private startWriting(): Promise<void> {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.writing = this.drain().finally(() => { this.writing = null; });
    return this.writing;
  }

  private async drain(): Promise<void> {
    while (this.dirty) {
      this.dirty = false;
      const contents = JSON.stringify(this.file, null, 2);
      try {
        await this.writeStore(this.dataFilePath, contents);
      } catch (error) {
        this.dirty = true;
        this.onPersistError(error);
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (this.dirty && !this.writing) void this.startWriting();
        }, this.retryDelayMs);
        this.retryTimer.unref?.();
        return;
      }
    }
  }

  private async load(): Promise<TodoFile> {
    let raw: string;
    try {
      raw = await fs.readFile(this.dataFilePath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, nextId: 1, items: [] };
      throw error;
    }
    const parsed = JSON.parse(raw) as Partial<TodoFile>;
    // An entry saved before AC-7 has no author; the panel was the only way to add one then.
    const items = (Array.isArray(parsed.items) ? parsed.items : []).map((item) => ({
      ...item,
      // @req FR-TODO-010 AC-1: an older server saves neither the field nor the rule that done clears it.
      inProgress: item.inProgress === true && !item.done,
      author: item.author ?? { kind: 'user' as const },
    }));
    const highest = items.reduce((max, item) => Math.max(max, item.id), 0);
    return { version: 1, nextId: Math.max(Number(parsed.nextId) || 1, highest + 1), items };
  }
}

function validTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.trim() : '';
  if (!title) throw new TodoValidationError('title');
  if (title.length > TODO_TITLE_MAX) throw new TodoValidationError('title', `to-do title is longer than ${TODO_TITLE_MAX} characters`);
  return title;
}

// @req FR-TODO-010 AC-2
function validState(current: TodoItem, { done, inProgress }: TodoUpdateInput): Pick<TodoItem, 'done' | 'inProgress'> {
  if (done !== undefined && typeof done !== 'boolean') throw new TodoValidationError('done');
  if (inProgress !== undefined && typeof inProgress !== 'boolean') throw new TodoValidationError('inProgress');
  if (done && inProgress) throw new TodoValidationError('inProgress');
  if (done) return { done: true, inProgress: false };
  if (inProgress) return { done: false, inProgress: true };
  return { done: done ?? current.done, inProgress: inProgress ?? current.inProgress };
}

function validDetail(value: unknown): string {
  if (typeof value !== 'string' || value.length > TODO_DETAIL_MAX) throw new TodoValidationError('detail');
  return value;
}
