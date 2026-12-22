// The words the memory window shares between its list, detail and roles tab.
import { activeLanguage, t } from '../../i18n/i18n.ts';
import { formatRelativeTime } from '../../utils/relativeTime.ts';
import type { MemoryItem, MemoryWriter } from './memoryViewerModel.ts';

export const absoluteTime = (at: string): string => new Date(at).toLocaleString(activeLanguage());
export const relativeTime = (at: string): string => formatRelativeTime(Date.parse(at), Date.now(), activeLanguage(), t('memoryViewer.justNow'));
export const formatCount = (count: number): string => new Intl.NumberFormat(activeLanguage()).format(count);

// @req FR-MEM-030 AC-3
export function writerName(writer: Pick<MemoryWriter, 'kind' | 'alias' | 'sessionKey'>): string {
  return writer.kind === 'user' ? t('memoryViewer.author.user') : writer.alias ?? closedSessionName(writer.sessionKey);
}

export function closedSessionName(sessionKey: string | null): string {
  return t('memoryViewer.closedSession', { key: (sessionKey ?? '').slice(0, 8) });
}

// @req FR-MEM-030 AC-3
/** The Workspace of an item, '' for a global one. */
export function workspaceName(item: Pick<MemoryItem, 'workspaceId'>, names: ReadonlyMap<string, string>): string {
  if (item.workspaceId === null) return '';
  return names.get(item.workspaceId) ?? deletedWorkspaceName(item.workspaceId);
}

export function deletedWorkspaceName(id: string): string {
  return `${t('memoryViewer.workspace.deleted')} (${id})`;
}
