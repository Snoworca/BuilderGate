// Makes a separate browser window look like the page it came from (FR-UIDS-028 AC-7).
//
// The window holds the app's static pop-out page (public/popout.html), which loads nothing of the
// app: the stylesheets are copied over and kept in step -- the dev server rewrites and adds style
// elements as files change -- and so are the root attributes the styles key on.

/** Root attributes the stylesheets read: the theme (tokens.css) and the UI language. */
const MIRRORED_ROOT_ATTRIBUTES = ['data-theme', 'lang'] as const;

/**
 * The mark on the root of the pop-out page. Its presence tells that the page has replaced the
 * empty one a new window starts with, and the page-only phone rules key on its absence.
 * @req FR-UIDS-028 AC-7
 */
export const POPOUT_ROOT_ATTRIBUTE = 'data-popout';

/**
 * Whether `doc` is the pop-out page, parsed. A new window first holds an empty page with no
 * doctype -- anything drawn there is in quirks mode -- until the pop-out page replaces it.
 * @req FR-UIDS-028 AC-2 AC-7
 */
export function isPopoutPageReady(doc: Document): boolean {
  return doc.readyState !== 'loading' && doc.documentElement !== null && doc.documentElement.hasAttribute(POPOUT_ROOT_ATTRIBUTE);
}

/**
 * Prepares the pop-out page of a separate window: mark, base address, title, stylesheets and root
 * attributes. Answers the function that stops the mirroring.
 * @req FR-UIDS-028 AC-7
 */
export function preparePopupDocument(popup: Document, home: Document, title: string): () => void {
  popup.documentElement.setAttribute(POPOUT_ROOT_ATTRIBUTE, '');
  // The page's own base, so the copied styles and the window content resolve addresses exactly
  // as they do in the page.
  const base = popup.createElement('base');
  base.href = home.baseURI;
  popup.head.prepend(base);
  popup.title = title;
  const stopStyles = mirrorHeadStyles(home, popup);
  const stopRoot = mirrorRootAttributes(home, popup);
  return () => {
    stopStyles();
    stopRoot();
  };
}

function isStyleSource(node: Element): node is HTMLStyleElement | HTMLLinkElement {
  if (node.localName === 'style') return true;
  return node.localName === 'link' && /(^|\s)stylesheet(\s|$)/i.test(node.getAttribute('rel') ?? '');
}

function syncCopy(source: HTMLStyleElement | HTMLLinkElement, copy: Element): void {
  for (const name of copy.getAttributeNames()) {
    if (!source.hasAttribute(name)) copy.removeAttribute(name);
  }
  for (const { name, value } of Array.from(source.attributes)) {
    // The link's address is taken resolved, so it does not depend on the copy's base.
    const wanted = name === 'href' && source.localName === 'link' ? (source as HTMLLinkElement).href : value;
    if (copy.getAttribute(name) !== wanted) copy.setAttribute(name, wanted);
  }
  if (source.localName === 'style' && copy.textContent !== source.textContent) {
    copy.textContent = source.textContent;
  }
}

/**
 * Lets `view`'s `instanceof Node` accept a node that another window made.
 *
 * A window moved between the page and a separate window keeps the nodes it was drawn with, and a
 * node goes on belonging to the window that made it. The drag library asks whether the pressed
 * node is a `Node` of the window it is in now, and would ignore every press on a window that came
 * from the other side. Only `Node` itself is widened: `Element`, `HTMLElement` and the rest answer
 * as before. The change lasts as long as the page.
 * @req FR-MSG-022 AC-13
 */
export function acceptForeignNodes(view: Window & typeof globalThis): void {
  const NodeConstructor = view.Node;
  if (Object.prototype.hasOwnProperty.call(NodeConstructor, Symbol.hasInstance)) return;
  const native = Function.prototype[Symbol.hasInstance];
  Object.defineProperty(NodeConstructor, Symbol.hasInstance, {
    configurable: true,
    value(this: unknown, value: unknown): boolean {
      if (native.call(this, value)) return true;
      if (this !== NodeConstructor || typeof value !== 'object' || value === null) return false;
      const node = value as { nodeType?: unknown; nodeName?: unknown };
      return typeof node.nodeType === 'number' && typeof node.nodeName === 'string';
    },
  });
}

/** Closer to the end than this, a scrolled list counts as held at its end. */
const AT_END_SLACK_PX = 24;

/**
 * Moves `element` under `parent`, which may be in another document, and puts back the scroll
 * positions inside it. A node that leaves its document loses them; a list that was at its end --
 * a conversation -- stays at its end at the new size. The positions are set again on the next
 * frame and when a stylesheet of the new document arrives, since an unstyled list cannot scroll.
 * @req FR-UIDS-028 AC-2
 * @req FR-MSG-022 AC-2
 */
export function moveKeepingScroll(element: HTMLElement, parent: HTMLElement): void {
  const scrolled: Array<{ node: Element; top: number; left: number; atEnd: boolean }> = [];
  for (const node of [element, ...Array.from(element.querySelectorAll('*'))]) {
    const top = node.scrollTop;
    const left = node.scrollLeft;
    if (top !== 0 || left !== 0) {
      scrolled.push({ node, top, left, atEnd: node.scrollHeight - top - node.clientHeight < AT_END_SLACK_PX });
    }
  }
  parent.append(element);
  if (scrolled.length === 0) return;
  const target = parent.ownerDocument;
  const restore = () => {
    for (const { node, top, left, atEnd } of scrolled) {
      if (node.ownerDocument !== target) continue;
      node.scrollTop = atEnd ? node.scrollHeight : top;
      node.scrollLeft = left;
    }
  };
  restore();
  target.defaultView?.requestAnimationFrame(restore);
  for (const link of Array.from(target.head?.querySelectorAll('link') ?? [])) {
    if (link.sheet !== null) continue;
    link.addEventListener('load', restore, { once: true });
    // @req FR-UIDS-028 AC-12
    link.addEventListener('error', restore, { once: true });
  }
}

/**
 * A `<style>` with the rules the page holds of `link`, or null when it holds none. For a stylesheet
 * the server no longer has: an update replaces the hashed files, and a tab opened before it goes on
 * with the ones it loaded.
 * @req FR-UIDS-028 AC-12
 */
function styleFromPage(link: HTMLLinkElement, to: Document): HTMLStyleElement | null {
  if (link.sheet === null) return null;
  const style = to.createElement('style');
  if (link.media !== '') style.media = link.media;
  style.textContent = Array.from(link.sheet.cssRules, (rule) => rule.cssText).join('\n');
  return style;
}

/**
 * Copies the page's `<style>` and stylesheet `<link>` elements into `to`, in order, and keeps
 * the copies in step with the page's head until the answered function is called.
 * @req FR-UIDS-028 AC-7
 */
export function mirrorHeadStyles(from: Document, to: Document): () => void {
  const copies = new Map<Element, Element>();
  const sync = () => {
    const sources = Array.from(from.head.children).filter(isStyleSource);
    const wanted = new Set<Element>(sources);
    for (const [source, copy] of copies) {
      if (!wanted.has(source)) {
        copy.remove();
        copies.delete(source);
      }
    }
    const ordered = sources.map((source) => {
      let copy = copies.get(source);
      if (copy === undefined) {
        const made = to.createElement(source.localName);
        copy = made;
        copies.set(source, made);
        if (source.localName === 'link') {
          // @req FR-UIDS-028 AC-12
          const link = source as HTMLLinkElement;
          const takeFromPage = () => {
            const style = styleFromPage(link, to);
            if (style === null || copies.get(source) !== made) return;
            copies.set(source, style);
            made.replaceWith(style);
          };
          made.addEventListener('error', () => {
            // The page may still be loading the same file; it has the rules once it is done.
            if (link.sheet === null) link.addEventListener('load', takeFromPage, { once: true });
            else takeFromPage();
          }, { once: true });
        }
      }
      // The rules taken from the page stand in for a link; there is nothing to keep in step.
      if (copy.localName === source.localName) syncCopy(source, copy);
      return copy;
    });
    // Re-inserting a stylesheet link reloads it, so the copies are only moved when the order differs.
    const present = Array.from(to.head.children).filter((child) => ordered.includes(child));
    if (present.length !== ordered.length || present.some((copy, index) => copy !== ordered[index])) {
      to.head.append(...ordered);
    }
  };
  const Observer = from.defaultView?.MutationObserver ?? MutationObserver;
  const observer = new Observer(sync);
  observer.observe(from.head, { childList: true, subtree: true, characterData: true, attributes: true });
  sync();
  return () => observer.disconnect();
}

/**
 * Copies the root attributes the styles key on and follows later changes, such as a theme switched
 * after the separate window opened.
 * @req FR-UIDS-028 AC-7
 */
export function mirrorRootAttributes(from: Document, to: Document): () => void {
  const sync = () => {
    for (const name of MIRRORED_ROOT_ATTRIBUTES) {
      const value = from.documentElement.getAttribute(name);
      if (value === null) to.documentElement.removeAttribute(name);
      else if (to.documentElement.getAttribute(name) !== value) to.documentElement.setAttribute(name, value);
    }
  };
  const Observer = from.defaultView?.MutationObserver ?? MutationObserver;
  const observer = new Observer(sync);
  observer.observe(from.documentElement, { attributes: true, attributeFilter: [...MIRRORED_ROOT_ATTRIBUTES] });
  sync();
  return () => observer.disconnect();
}