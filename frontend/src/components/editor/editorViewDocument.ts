// Keeps the CodeMirror editors of a window that changed document working (FR-MDE-036 AC-4).
//
// An editor remembers the document it was created in: it reads the selection there, listens
// there for selection changes and window resizes, and mounts its styles there. Moved into a
// separate browser window it has to be told. Its own size observers belong to the main tab and
// are not relied on in another window, so the caller asks for a measure when the size changes.

import { EditorView } from '@codemirror/view';

/** Every editor drawn under `root`. */
export function editorViewsUnder(root: ParentNode): EditorView[] {
  const views: EditorView[] = [];
  for (const content of Array.from(root.querySelectorAll<HTMLElement>('.cm-content'))) {
    const view = EditorView.findFromDOM(content);
    if (view !== null && !views.includes(view)) views.push(view);
  }
  return views;
}

/** Points every editor under `root` at the document it is in now and has it measure itself. @req FR-MDE-036 AC-4 */
export function followDocument(root: ParentNode, ownerDocument: Document): void {
  for (const view of editorViewsUnder(root)) {
    view.setRoot(ownerDocument);
    view.requestMeasure();
  }
}

/** Has every editor under `root` measure itself again. @req FR-MDE-036 AC-4 */
export function remeasureEditors(root: ParentNode): void {
  for (const view of editorViewsUnder(root)) view.requestMeasure();
}
