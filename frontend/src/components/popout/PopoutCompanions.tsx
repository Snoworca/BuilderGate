// What belongs to a window that can be taken out but is drawn beside it rather than inside it:
// its dialogs, its panels, its notices. They follow the window into its separate browser window
// and back into the page (FR-MSG-022 AC-6).
import type { ReactNode } from 'react';
import { MovableWindowContext, OwnerDocumentContext, useOwnerDocument } from './ownerDocument.ts';
import { usePoppedWindow } from './popoutStore.ts';

/** Draws `children` in the document the window named `id` is in right now. @req FR-MSG-022 AC-6 */
export function PopoutCompanions({ id, children }: { id: string; children: ReactNode }) {
  const home = useOwnerDocument();
  const popped = usePoppedWindow(id);
  return (
    <OwnerDocumentContext.Provider value={popped?.owner ?? home}>
      <MovableWindowContext.Provider value>{children}</MovableWindowContext.Provider>
    </OwnerDocumentContext.Provider>
  );
}
