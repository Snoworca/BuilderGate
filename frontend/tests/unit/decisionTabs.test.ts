// FR-DEC-020: the open decision requests as tabs of one decision window -- which tab is shown, which are unread,
// what an arrival does -- and the surface the window last used, kept in this browser. Values and the store only;
// the window itself is rendered in decisionTabsWindow.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const {
  activateDecisionTab, addDecisionTab, activeDecisionId, closeAllDecisions, closeDecision, openDecision, openDecisionIds, unseenDecisionIds,
} = await import('../../src/components/decision/decisionWindowStore.ts');
const { planDecisionArrivals } = await import('../../src/components/decision/decisionAutoOpen.ts');
const { decisionTabKeyTarget } = await import('../../src/components/decision/decisionTabsModel.ts');
const { DECISION_LAST_SURFACE_KEY, readDecisionLastSurface, rememberDecisionSurface } = await import('../../src/components/decision/decisionSurfaceMemory.ts');
type DecisionListSource = import('../../src/components/decision/decisionListModel.ts').DecisionListSource;

test.afterEach(() => {
  closeAllDecisions();
  localStorage.clear();
});

const row = (id: string, session = 'k-shown') => ({ id, status: 'pending', title: 'T ' + id, requesterAlias: 'a', requesterSessionKey: session }) as unknown as DecisionListSource;
const context = { renderedSessionKeys: ['k-shown'], tabVisible: true, decisionWindowOpen: false, mobile: false, tabsOpen: false };

test('FR-DEC-020 AC-2: a tab added for an arrival goes last, unread, and leaves the shown tab shown', () => {
  openDecision('a');
  assert.equal(activeDecisionId(), 'a');
  addDecisionTab('b');
  addDecisionTab('c');
  assert.deepEqual(openDecisionIds(), ['a', 'b', 'c']);
  assert.equal(activeDecisionId(), 'a');
  assert.deepEqual([...unseenDecisionIds()], ['b', 'c']);
  // An arrival already open adds nothing and changes nothing.
  addDecisionTab('b');
  assert.deepEqual(openDecisionIds(), ['a', 'b', 'c']);
});

test('FR-DEC-020 AC-2: the first tab of a closed window is the shown one', () => {
  addDecisionTab('a');
  assert.equal(activeDecisionId(), 'a');
  assert.deepEqual([...unseenDecisionIds()], []);
});

test('FR-DEC-020 AC-3: selecting a tab shows it and clears its unread mark; opening a request selects it, adding it when it has no tab', () => {
  openDecision('a');
  addDecisionTab('b');
  activateDecisionTab('b');
  assert.equal(activeDecisionId(), 'b');
  assert.deepEqual([...unseenDecisionIds()], []);
  openDecision('c');
  assert.deepEqual(openDecisionIds(), ['a', 'b', 'c']);
  assert.equal(activeDecisionId(), 'c');
  openDecision('a');
  assert.equal(activeDecisionId(), 'a');
  activateDecisionTab('nope');
  assert.equal(activeDecisionId(), 'a');
});

test('FR-DEC-020 AC-4: closing the shown tab shows the one on its right, else the one on its left; closing another keeps the shown one', () => {
  openDecision('a');
  addDecisionTab('b');
  addDecisionTab('c');
  activateDecisionTab('b');
  closeDecision('b');
  assert.equal(activeDecisionId(), 'c', 'the right neighbour');
  assert.deepEqual([...unseenDecisionIds()], [], 'the tab shown now is read');
  closeDecision('c');
  assert.equal(activeDecisionId(), 'a', 'no right neighbour: the left one');
  addDecisionTab('d');
  closeDecision('d');
  assert.equal(activeDecisionId(), 'a');
  closeDecision('a');
  assert.equal(activeDecisionId(), null);
  assert.deepEqual(openDecisionIds(), []);
});

test('FR-DEC-020 AC-4: closing the window closes every tab', () => {
  openDecision('a');
  addDecisionTab('b');
  closeAllDecisions();
  assert.deepEqual(openDecisionIds(), []);
  assert.equal(activeDecisionId(), null);
  assert.deepEqual([...unseenDecisionIds()], []);
});

test('FR-DEC-020 AC-2: while the decision window is open every arrival becomes a tab and raises no notice, whatever terminal it came from', () => {
  const plan = planDecisionArrivals([row('x', 'k-other'), row('y', 'k-other')], { ...context, tabsOpen: true, decisionWindowOpen: true, tabVisible: false });
  assert.deepEqual(plan.open, ['x', 'y']);
  assert.equal(plan.notice, null);
});

test('FR-DEC-020 AC-2: with the window closed the first arrival that FR-DEC-009 AC-8 allows opens it and the rest become its tabs', () => {
  const plan = planDecisionArrivals([row('x', 'k-other'), row('y'), row('z', 'k-other')], context);
  assert.deepEqual(plan.open, ['y', 'z']);
  assert.equal(plan.notice, null, 'the newest arrival opened as a tab, so no notice');
  const blocked = planDecisionArrivals([row('x', 'k-other')], context);
  assert.deepEqual(blocked.open, []);
  assert.equal(blocked.notice?.id, 'x');
  const listOpen = planDecisionArrivals([row('x')], { ...context, decisionWindowOpen: true });
  assert.deepEqual(listOpen.open, [], 'the list or the decision page is open: only a notice');
  assert.equal(listOpen.notice?.id, 'x');
});

test('FR-DEC-020 AC-1: a phone or touch screen adds no tabs by itself', () => {
  const plan = planDecisionArrivals([row('x')], { ...context, mobile: true, tabsOpen: true, decisionWindowOpen: true });
  assert.deepEqual(plan.open, []);
  assert.equal(plan.notice?.id, 'x');
});

test('FR-DEC-020 AC-3: Left, Right, Home and End move between tabs, wrapping; other keys move nothing', () => {
  assert.equal(decisionTabKeyTarget('ArrowRight', 0, 3), 1);
  assert.equal(decisionTabKeyTarget('ArrowRight', 2, 3), 0);
  assert.equal(decisionTabKeyTarget('ArrowLeft', 0, 3), 2);
  assert.equal(decisionTabKeyTarget('Home', 2, 3), 0);
  assert.equal(decisionTabKeyTarget('End', 0, 3), 2);
  assert.equal(decisionTabKeyTarget('Enter', 1, 3), null);
  assert.equal(decisionTabKeyTarget('ArrowRight', 0, 0), null);
});

test('FR-DEC-020 AC-5: the surface is kept under buildergate.decision.lastSurface; nothing or anything else reads as no choice', () => {
  assert.equal(DECISION_LAST_SURFACE_KEY, 'buildergate.decision.lastSurface');
  assert.equal(readDecisionLastSurface(), null);
  rememberDecisionSurface('out');
  assert.equal(localStorage.getItem(DECISION_LAST_SURFACE_KEY), 'popout');
  assert.equal(readDecisionLastSurface(), 'popout');
  rememberDecisionSurface('page');
  assert.equal(readDecisionLastSurface(), 'page');
  localStorage.setItem(DECISION_LAST_SURFACE_KEY, 'sideways');
  assert.equal(readDecisionLastSurface(), null);
});
