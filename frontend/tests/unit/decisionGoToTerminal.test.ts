// FR-DEC-007 AC-3 AC-13 AC-15: the one function App builds from the tab sessionKey to bring a session's terminal forward,
// used by Go to terminal and by a decision delivered from its surface. Pure: the moves are recorded calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createGoToTerminal } from '../../src/components/decision/decisionGoToTerminal.ts';

const tabs = [
  { id: 't1', workspaceId: 'w1', sessionKey: 'k-web' },
  { id: 't2', workspaceId: 'w1' },
  { id: 't3', workspaceId: 'w2', sessionKey: 'k-api' },
];

function recorder(options: { focusMainThrows?: boolean; activation?: Promise<void> } = {}) {
  const calls: string[] = [];
  const goTo = createGoToTerminal({
    tabs: () => tabs,
    focusMainWindow: () => { calls.push('focus-main'); if (options.focusMainThrows) throw new Error('blocked'); },
    showWorkspaceScreen: () => { calls.push('workspace-screen'); },
    activateWorkspace: (workspaceId) => { calls.push('workspace ' + workspaceId); },
    activateTab: (workspaceId, tabId) => { calls.push('tab ' + workspaceId + '/' + tabId); return options.activation; },
    focusTerminal: (tabId) => { calls.push('terminal ' + tabId); },
  });
  return { calls, goTo };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('FR-DEC-007 AC-13: the session is found by its tab sessionKey; Settings gives way to the workspace screen, then its workspace, its tab and its terminal', async () => {
  const { calls, goTo } = recorder();
  goTo('k-api');
  await flush();
  assert.deepEqual(calls, ['focus-main', 'workspace-screen', 'workspace w2', 'tab w2/t3', 'terminal t3']);
});

test('FR-DEC-007 AC-13: the tab shows at once and its terminal is focused right away, without waiting for the server to save the tab choice', () => {
  const { calls, goTo } = recorder({ activation: new Promise<void>(() => undefined) });
  goTo('k-web');
  assert.deepEqual(calls, ['focus-main', 'workspace-screen', 'workspace w1', 'tab w1/t1', 'terminal t1'], 'all in the same turn');
});

test('FR-DEC-007 AC-13: a failed save of the tab choice neither stops the move nor surfaces as an unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const { calls, goTo } = recorder({ activation: Promise.reject(new Error('save failed')) });
    goTo('k-api');
    await flush();
    await flush();
    assert.equal(calls.at(-1), 'terminal t3');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('FR-DEC-007 AC-15: focusing the main window is only tried; a refusal does not stop the move', async () => {
  const { calls, goTo } = recorder({ focusMainThrows: true });
  goTo('k-api');
  await flush();
  assert.deepEqual(calls, ['focus-main', 'workspace-screen', 'workspace w2', 'tab w2/t3', 'terminal t3']);
});

test('FR-DEC-007 AC-13: a session with no tab moves nothing', async () => {
  const { calls, goTo } = recorder();
  goTo('k-gone');
  await flush();
  assert.deepEqual(calls, []);
});

test('FR-DEC-007 AC-3 AC-13: App builds the function once and gives it to every DecisionWindow it draws as onGoToTerminal', () => {
  const app = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  assert.equal(app.split('createGoToTerminal(').length - 1, 1, 'one function, built in App');
  const renders = app.split('<DecisionWindow ').slice(1).map((rest) => rest.slice(0, rest.indexOf('/>')));
  assert.equal(renders.length, 2, 'the page and the windows');
  for (const element of renders) assert.match(element, /onGoToTerminal=\{goToDecisionTerminal\}/, element);
  assert.match(app, /const goToDecisionTerminal = [\s\S]{0,80}createGoToTerminal\(/, 'the function given is the one built');
});
