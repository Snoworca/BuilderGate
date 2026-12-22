import { Chip } from '../ui';
import { t } from '../../i18n/i18n.ts';
import type { MemoryScope } from './memoryViewerModel.ts';

// @req FR-MEM-030 AC-8
export function MemoryScopeChip({ scope }: { scope: MemoryScope }) {
  return (
    <Chip tone={scope === 'global' ? 'accent' : 'neutral'} className={`memory-scope-chip is-${scope}`}>
      {scope === 'global' ? t('memoryViewer.scope.global') : t('memoryViewer.scope.workspace')}
    </Chip>
  );
}
