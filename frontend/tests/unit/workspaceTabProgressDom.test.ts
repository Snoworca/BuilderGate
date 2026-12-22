// FR-SBOARD-014 AC-7: the word after a tab's name when its session is blocked or asks for a review, rendered under jsdom.
// Runs through test:unit:side-dock (tsx + asset stubs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { WorkspaceTabBar } = await import('../../src/components/Workspace/WorkspaceTabBar.tsx');
const { sessionMetaStore } = await import('../../src/components/SessionMeta/sessionMetaStore.ts');

const STATES = ['in_progress', 'blocked', 'review', 'done', null];
const tabs = STATES.map((state, sortOrder) => ({
  id: String(state), sessionId: `s-${state}`, sessionKey: `key-${state}`, name: `tab ${state}`, colorIndex: 0, cwd: '/work', status: 'idle',
  createdAt: '2026-12-01T00:00:00.000Z', sortOrder, workspaceId: 'w1', shellType: 'bash',
})) as never[];
const report = (states: ReadonlyArray<string | null>) => new Map(STATES.map((name, index) => [`key-${name}`, { progress: states[index] && { state: states[index], summary: '', reportedAt: '2026-12-22T00:00:00.000Z' } }])) as never;

async function render(compact: boolean) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(WorkspaceTabBar, {
      tabs, activeTabId: 'done', maxTabs: 8, compact,
      onSelectTab: () => {}, onCloseTab: () => {}, onRenameTab: () => {}, onAddTab: () => {}, onReorderTabs: () => {},
    }));
  });
  const tab = (id: string) => container.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!;
  return { tab, mark: (id: string) => tab(id).querySelector<HTMLElement>('.workspace-tab-progress'), cleanup: () => act(async () => { root.unmount(); container.remove(); }) };
}

test('FR-SBOARD-014 AC-7 only a blocked or review session is marked in the tab strip, in words after its name, and at once', async () => {
  sessionMetaStore.update((view) => ({ ...view, sessions: report(STATES) }));
  const bar = await render(false);
  assert.deepEqual(STATES.map((state) => bar.mark(String(state))?.textContent ?? null), [null, en['sessionMeta.progress.blocked'], en['sessionMeta.progress.review'], null, null]);
  assert.equal(bar.mark('blocked')?.previousElementSibling?.className, 'workspace-tab-name');
  assert.ok(bar.mark('blocked')?.classList.contains('workspace-tab-progress--danger'));
  assert.ok(bar.mark('review')?.classList.contains('workspace-tab-progress--accent'));
  await act(async () => { sessionMetaStore.update((view) => ({ ...view, sessions: report([null, 'done', 'review', 'blocked', null]) })); });
  assert.deepEqual(STATES.map((state) => bar.mark(String(state)) !== null), [false, false, true, true, false]);
  await bar.cleanup();
});

test('FR-SBOARD-014 AC-7 a compact tab is named by its title, so its mark describes it', async () => {
  sessionMetaStore.update((view) => ({ ...view, sessions: report(STATES) }));
  const bar = await render(true);
  const describedBy = bar.tab('blocked').getAttribute('aria-describedby') ?? '';
  assert.equal(document.getElementById(describedBy)?.textContent, en['sessionMeta.progress.blocked']);
  await bar.cleanup();
});
