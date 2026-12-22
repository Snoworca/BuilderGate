// The memory window without React: what the server sends (IR-MEM-001, FR-MEM-032), how pages are read, the
// stored scope filter, the export file and the version an edit has to name.
import { t } from '../../i18n/i18n.ts';
import { apiErrorLine } from '../../services/apiErrorMessages.ts';
import type { SessionRole } from '../SessionRoles/roleTypes.ts';

export const MEMORY_CHANGED_EVENT = 'memory:changed';
/** The server's limits (MemoryService.ts). */
export const MEMORY_CONTENT_MAX = 2000;
export const REMOVE_IDS_MAX = 100;

export type MemoryScope = 'global' | 'workspace';

export interface MemoryWriter {
  kind: 'session' | 'user';
  sessionKey: string | null;
  alias: string | null;
  tabOpen: boolean;
}

export interface MemoryItem {
  id: number;
  content: string;
  scope: MemoryScope;
  workspaceId: string | null;
  author: MemoryWriter;
  updatedBy: MemoryWriter;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryUsage {
  limitChars: number;
  scopes: Array<{ scope: MemoryScope; workspaceId: string | null; usedChars: number; items: number }>;
}

export interface MemoryPage {
  items: MemoryItem[];
  total: number;
  nextCursor: string | null;
  /** How a query was matched; null for a plain list. */
  search: { mode: string } | null;
  usage: MemoryUsage;
}

/** workspaceId '' stands for every Workspace. */
export interface MemoryFilter {
  scope: 'all' | MemoryScope;
  workspaceId: string;
}

export interface MemoryQuery extends MemoryFilter {
  query: string;
}

export interface BrowseRequest extends MemoryQuery {
  cursor?: string;
}

export interface MemoryRefusal {
  code: string | undefined;
  /** One readable line in the UI language. */
  message: string;
  /** MEMORY_DUPLICATE: the memory that is there already. */
  existing: MemoryItem | null;
  /** MEMORY_CHANGED: the memory as it is now. */
  current: MemoryItem | null;
  /** MEMORY_STORE_UNAVAILABLE: why the store cannot be used. */
  reason: string | null;
  /** SESSION_META_INVALID: the field that was refused. @req FR-SBOARD-015 AC-5 */
  field?: string | null;
}

export type MemoryAnswer<T> = { ok: true; value: T } | { ok: false; refusal: MemoryRefusal };

export interface RoleHistoryItem {
  id: number;
  at: string;
  event: string;
  role: SessionRole;
  session: { sessionKey: string; alias: string | null };
  actor: { kind: 'session' | 'user' | 'system'; sessionKey: string | null; alias: string | null };
}

export interface RoleHistoryPage {
  items: RoleHistoryItem[];
  nextCursor: string | null;
}

/** The window's calls; services/api.ts provides the real one. A refusal or a lost request is an answer. */
export interface MemoryViewerClient {
  browse(request: BrowseRequest): Promise<MemoryAnswer<MemoryPage>>;
  add(input: { content: string; scope: MemoryScope; workspaceId?: string }): Promise<MemoryAnswer<MemoryItem>>;
  replace(id: number, input: { content: string; expectedUpdatedAt: string }): Promise<MemoryAnswer<MemoryItem>>;
  /** The ids that were deleted. */
  remove(ids: number[]): Promise<MemoryAnswer<number[]>>;
  /** Deletes every memory there is; how many that were. @req FR-MEM-034 AC-5 */
  removeAll(): Promise<MemoryAnswer<number>>;
  roleHistory(cursor?: string): Promise<MemoryAnswer<RoleHistoryPage>>;
}

export interface MemoryWorkspace {
  id: string;
  name: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const itemOrNull = (value: unknown): MemoryItem | null => (isRecord(value) ? value as unknown as MemoryItem : null);

export function lostRequest(): MemoryRefusal {
  return { code: undefined, message: t('memoryViewer.error.network'), existing: null, current: null, reason: null };
}

/** A route's answer: `pick` takes the value out of a good body. */
export function readMemoryAnswer<T>(status: number, data: unknown, pick: (data: Record<string, unknown>) => T): MemoryAnswer<T> {
  if (status < 400 && isRecord(data)) return { ok: true, value: pick(data) };
  const error = isRecord(data) && isRecord(data.error) ? data.error : {};
  const code = textOrNull(error.code) ?? undefined;
  return {
    ok: false,
    refusal: {
      code,
      message: apiErrorLine(code, textOrNull(error.message) ?? undefined) ?? lostRequest().message,
      existing: itemOrNull(error.existing),
      current: itemOrNull(error.current),
      reason: textOrNull(error.reason),
      field: textOrNull(error.field),
    },
  };
}

/** An item that moved between two pages while they were read comes once. */
export function withoutRepeats<T extends { id: number }>(items: readonly T[]): T[] {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}

// @req FR-MEM-030 AC-5
// @req FR-MEM-033 AC-1
/** Reads from the start until at least `atLeast` items came or the list ends. */
export async function readPages(client: Pick<MemoryViewerClient, 'browse'>, query: MemoryQuery, atLeast: number): Promise<MemoryAnswer<MemoryPage>> {
  let answer = await client.browse(query);
  if (!answer.ok) return answer;
  let items = answer.value.items;
  while (answer.value.nextCursor !== null && items.length < atLeast) {
    answer = await client.browse({ ...query, cursor: answer.value.nextCursor });
    if (!answer.ok) return answer;
    items = withoutRepeats([...items, ...answer.value.items]);
  }
  return { ok: true, value: { ...answer.value, items } };
}

const EXPORT_TRIES = 3;

/** The newest changes under a filter and how many items it holds: any add, edit or deletion shows here. */
async function readMark(client: Pick<MemoryViewerClient, 'browse'>, { scope, workspaceId }: MemoryQuery): Promise<MemoryAnswer<string>> {
  const newest = await client.browse({ scope, workspaceId, query: '' });
  if (!newest.ok) return newest;
  return { ok: true, value: JSON.stringify([newest.value.total, newest.value.items.map(({ id, updatedAt }) => [id, updatedAt])]) };
}

// @req FR-MEM-033 AC-1
// @req FR-MEM-034 AC-2
/**
 * Every item of the query as it is stored at one moment. A memory changed while the pages are read moves to
 * the front, behind the cursor, so a read that something changed under starts over; a list that never holds
 * still is refused rather than given with a gap.
 */
export async function readAll(client: Pick<MemoryViewerClient, 'browse'>, query: MemoryQuery): Promise<MemoryAnswer<MemoryItem[]>> {
  for (let tries = 0; tries < EXPORT_TRIES; tries += 1) {
    const before = await readMark(client, query);
    if (!before.ok) return before;
    const all = await readPages(client, query, Infinity);
    if (!all.ok) return all;
    const after = await readMark(client, query);
    if (!after.ok) return after;
    if (before.value === after.value && all.value.items.length === all.value.total) return { ok: true, value: all.value.items };
  }
  return { ok: false, refusal: { ...lostRequest(), message: t('memoryViewer.export.changing') } };
}

const FILTER_STORAGE_KEY = 'buildergate.memoryViewer.filter';
export const EVERY_SCOPE: MemoryFilter = { scope: 'all', workspaceId: '' };

// @req FR-MEM-030 AC-2
export function readFilter(storage: Pick<Storage, 'getItem'>): MemoryFilter {
  try {
    const stored: unknown = JSON.parse(storage.getItem(FILTER_STORAGE_KEY) ?? 'null');
    if (!isRecord(stored)) return EVERY_SCOPE;
    if (stored.scope === 'global') return { scope: 'global', workspaceId: '' };
    if (stored.scope === 'workspace') return { scope: 'workspace', workspaceId: textOrNull(stored.workspaceId) ?? '' };
  } catch {
    // Not what this window wrote, or no storage: every scope.
  }
  return EVERY_SCOPE;
}

export function writeFilter(storage: Pick<Storage, 'setItem'>, filter: MemoryFilter): void {
  try {
    storage.setItem(FILTER_STORAGE_KEY, JSON.stringify(filter));
  } catch {
    // Storage full or refused: the choice lasts for this window only.
  }
}

/** Workspaces that still hold memories but are gone from the list. */
export function deletedWorkspaceIds(usage: MemoryUsage | null, workspaces: readonly MemoryWorkspace[]): string[] {
  const known = new Set(workspaces.map(({ id }) => id));
  return (usage?.scopes ?? []).flatMap(({ workspaceId }) => (workspaceId !== null && !known.has(workspaceId) ? [workspaceId] : []));
}

// @req FR-MEM-031 AC-3
/** The memory as someone else left it after the edit began, or null while nobody changed it. */
export function newestTheirs(edited: MemoryItem, listed: MemoryItem | null, refused: MemoryItem | null): MemoryItem | null {
  const later = [listed, refused].filter((item): item is MemoryItem => item !== null && item.updatedAt > edited.updatedAt);
  return later.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? null;
}

// @req FR-MEM-033 AC-2
export function exportFile(items: readonly MemoryItem[], workspaceNames: ReadonlyMap<string, string>, at: Date): { fileName: string; text: string } {
  const exported = items.map((item) => ({
    id: item.id,
    scope: item.scope,
    workspaceId: item.workspaceId,
    workspaceName: item.workspaceId === null ? null : workspaceNames.get(item.workspaceId) ?? null,
    content: item.content,
    author: { kind: item.author.kind, sessionKey: item.author.sessionKey, alias: item.author.alias },
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }));
  return {
    fileName: `agent-memory-${at.toISOString().slice(0, 10)}.json`,
    text: JSON.stringify({ exportedAt: at.toISOString(), items: exported }, null, 2),
  };
}
