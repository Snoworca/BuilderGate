// FR-UIDS-034: the side panels open right now, as their owners announce them, and the places in the dock areas each
// is drawn into. An owner (the to-do panel, the decision requests) keeps its own React tree and draws its body and
// its header actions into those places, so the dock never remounts what a panel holds.
import { useLayoutEffect, useSyncExternalStore } from 'react';
import type { IconName } from '../common/iconGlyphs.ts';
import { sideDockPanelShown, useSideDockLayout } from './sideDockModel.ts';

export interface SideDockPanelInfo {
  title: string;
  icon: IconName;
  /** The number the folded area shows beside the icon; none when null. */
  count?: number | null;
}

export interface SideDockPanelPlaces {
  /** Where the owner draws the panel's content. */
  body: HTMLElement | null;
  /** Where the owner draws its own buttons in the panel header. */
  actions: HTMLElement | null;
  /** The body is on screen: the panel, its area and its tab are unfolded and selected. */
  shown: boolean;
}

let panels: ReadonlyMap<string, SideDockPanelInfo> = new Map();
let places: ReadonlyMap<string, { body: HTMLElement | null; actions: HTMLElement | null }> = new Map();
const listeners = new Set<() => void>();
const publish = () => { for (const listener of [...listeners]) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

const sameInfo = (a: SideDockPanelInfo | undefined, b: SideDockPanelInfo | null) =>
  a !== undefined && b !== null && a.title === b.title && a.icon === b.icon && (a.count ?? null) === (b.count ?? null);

// @req FR-UIDS-034 AC-1
/** The owner opened (info) or closed (null) its panel. */
export function setSideDockPanel(id: string, info: SideDockPanelInfo | null): void {
  if (info === null ? !panels.has(id) : sameInfo(panels.get(id), info)) return;
  const next = new Map(panels);
  if (info === null) next.delete(id);
  else next.set(id, { ...info });
  panels = next;
  publish();
}

/** The dock drew (or took away) the body or the header actions place of a panel. */
export function setSideDockPlace(id: string, part: 'body' | 'actions', element: HTMLElement | null): void {
  const current = places.get(id) ?? { body: null, actions: null };
  if (current[part] === element) return;
  places = new Map(places).set(id, { ...current, [part]: element });
  publish();
}

export function sideDockPanels(): ReadonlyMap<string, SideDockPanelInfo> {
  return panels;
}

// @req FR-UIDS-034 AC-1
export function useSideDockPanels(): ReadonlyMap<string, SideDockPanelInfo> {
  return useSyncExternalStore(subscribe, sideDockPanels, sideDockPanels);
}

const readPlaces = () => places;

// @req FR-UIDS-034 AC-1 AC-4
/**
 * Announces the owner's panel while info is given and takes it away when info is null or the owner goes; answers where
 * to draw it and whether it shows.
 */
export function useSideDockPanel(id: string, info: SideDockPanelInfo | null): SideDockPanelPlaces {
  const open = info !== null;
  const title = info?.title;
  const icon = info?.icon;
  const count = info?.count ?? null;
  useLayoutEffect(() => {
    setSideDockPanel(id, open && title !== undefined && icon !== undefined ? { title, icon, count } : null);
  }, [id, open, title, icon, count]);
  useLayoutEffect(() => () => setSideDockPanel(id, null), [id]);
  const all = useSyncExternalStore(subscribe, readPlaces, readPlaces);
  const current = useSideDockPanels();
  const layout = useSideDockLayout();
  const place = all.get(id);
  return {
    body: open ? place?.body ?? null : null,
    actions: open ? place?.actions ?? null : null,
    shown: open && sideDockPanelShown(layout, id, [...current.keys()]),
  };
}
