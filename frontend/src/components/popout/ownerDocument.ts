// The document and window a piece of the interface is drawn in (FR-UIDS-028 AC-8).
//
// A window taken out into a separate browser window keeps running in the main tab's React tree,
// but its DOM now belongs to another document. Whatever that content opens -- a dialog, a context
// menu, a popover -- has to put itself into that document, listen there for outside presses and
// keys, measure that window's viewport and take its frames from it. This context says which one;
// without a provider it is the page itself.

import { createContext, useContext } from 'react';

export interface OwnerDocument {
  readonly document: Document;
  readonly window: Window & typeof globalThis;
}

export const OwnerDocumentContext = createContext<OwnerDocument | null>(null);

let main: OwnerDocument | null = null;

/** The page itself. One value, so effects keyed on it do not rerun. */
export function mainOwnerDocument(): OwnerDocument {
  main ??= { document, window };
  return main;
}

/** @req FR-UIDS-028 AC-8 */
export function useOwnerDocument(): OwnerDocument {
  return useContext(OwnerDocumentContext) ?? mainOwnerDocument();
}

/**
 * Whether the windows opened here can change document while they are open: those of a window that
 * can be taken out, and those drawn beside it. Such a window draws into a container of its own,
 * which is moved whole, so what the user typed into it is kept.
 * @req FR-MSG-022 AC-6 AC-11
 */
export const MovableWindowContext = createContext(false);

const ELEMENT_NODE = 1;
const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

/**
 * Whether `value` is an element, from any window.
 *
 * Every window has its own `Element` and `HTMLElement`, so `instanceof` answers no for a node the
 * separate window created -- a menu React drew there, say. The node type does not depend on the
 * window.
 * @req FR-UIDS-028 AC-8
 */
export function isElementNode(value: unknown): value is Element {
  return typeof value === 'object' && value !== null && (value as { nodeType?: unknown }).nodeType === ELEMENT_NODE;
}

/** Whether `value` is an input element, from any window. @req FR-FEX-034 AC-4 */
export function isInputElementNode(value: unknown): value is HTMLInputElement {
  return isElementNode(value) && value.namespaceURI === XHTML_NAMESPACE && value.localName === 'input';
}

/** Whether `value` is an HTML element, from any window. @req FR-UIDS-028 AC-8 */
export function isHTMLElementNode(value: unknown): value is HTMLElement {
  return isElementNode(value) && value.namespaceURI === XHTML_NAMESPACE;
}