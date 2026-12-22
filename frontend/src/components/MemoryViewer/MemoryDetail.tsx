// The full content of the chosen memory and what is known about it.
// @req FR-MEM-030 AC-2 AC-3
import { Button } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { MemoryScopeChip } from './MemoryScopeChip.tsx';
import { MEMORY_CONTENT_MAX, type MemoryItem, type MemoryWriter } from './memoryViewerModel.ts';
import { absoluteTime, formatCount, workspaceName, writerName } from './memoryViewerText.ts';

export interface MemoryDetailProps {
  item: MemoryItem;
  gone: boolean;
  workspaceNames: ReadonlyMap<string, string>;
  onCopy: (view: Window) => void;
  onEdit: () => void;
  onDelete: () => void;
}

function Writer({ writer, at }: { writer: MemoryWriter; at: string }) {
  return <dd>{writerName(writer)}{writer.tabOpen && <span className="memory-tab-open"> · {t('memoryViewer.tabOpen')}</span>} · <time dateTime={at}>{absoluteTime(at)}</time></dd>;
}

export function MemoryDetail({ item, gone, workspaceNames, onCopy, onEdit, onDelete }: MemoryDetailProps) {
  return (
    <>
      <div className="memory-detail-head">
        <MemoryScopeChip scope={item.scope} />
        <span className="memory-row-workspace">{workspaceName(item, workspaceNames)}</span>
        <span className="memory-detail-actions">
          <Button size="sm" icon="copy" onClick={(event) => onCopy(event.currentTarget.ownerDocument.defaultView ?? window)}>{t('memoryViewer.copy')}</Button>
          {!gone && <Button size="sm" icon="edit" onClick={onEdit}>{t('memoryViewer.edit')}</Button>}
          {!gone && <Button size="sm" icon="trash" variant="danger-text" onClick={onDelete}>{t('memoryViewer.delete')}</Button>}
        </span>
      </div>
      <pre className="memory-detail-content">{item.content}</pre>
      <dl className="memory-detail-meta">
        <dt>{t('memoryViewer.meta.id')}</dt><dd>#{item.id}</dd>
        <dt>{t('memoryViewer.meta.written')}</dt><Writer writer={item.author} at={item.createdAt} />
        <dt>{t('memoryViewer.meta.edited')}</dt><Writer writer={item.updatedBy} at={item.updatedAt} />
        <dt>{t('memoryViewer.meta.length')}</dt><dd>{formatCount(item.content.length)} / {formatCount(MEMORY_CONTENT_MAX)}</dd>
      </dl>
    </>
  );
}
