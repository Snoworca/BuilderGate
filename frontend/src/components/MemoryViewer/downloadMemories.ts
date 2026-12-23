// @req FR-MEM-033 AC-2
import { downloadBlob } from '../../utils/downloadBlob.ts';
import { exportFile, type MemoryItem } from './memoryViewerModel.ts';

export function downloadMemories(items: readonly MemoryItem[], workspaceNames: ReadonlyMap<string, string>): void {
  const file = exportFile(items, workspaceNames, new Date());
  downloadBlob(new Blob([file.text], { type: 'application/json' }), file.fileName);
}
