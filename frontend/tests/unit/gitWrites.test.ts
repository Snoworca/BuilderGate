// FR-GIT-016 ~ FR-GIT-018, FR-GIT-022, FR-GIT-024, REL-GIT-001, NFR-GIT-003: the Git window's writes, rendered under jsdom (test:unit:git-viewer).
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
const { useGitWrites, createGitWritesStore, disposeGitWritesStore } = await import('../../src/components/Git/useGitWrites.tsx');
const { GitApiError } = await import('../../src/components/Git/gitApi.ts');

const win = document.defaultView as Window & typeof globalThis;
const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => { for (const c of [...mounted]) await c(); });
async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return { container, root, cleanup };
}
const wait = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const key = (el: Element, k: string, shiftKey = false) => act(async () => { el.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true })); });
const typeInto = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
});

type Args = unknown[];
const H = 'h'.repeat(40);
function fakeClient() {
  const calls: Array<[string, ...Args]> = [];
  const answers: Record<string, (...args: Args) => unknown> = {};
  const c: Record<string, unknown> = { calls, answers };
  for (const m of ['switchCheck', 'switchBranch', 'createBranch', 'deleteCheck', 'deleteBranch', 'restoreBranch', 'remoteDeleteCheck', 'remoteBranch', 'submoduleCheck', 'updateSubmodules', 'branches', 'summary', 'abortJob']) {
    c[m] = async (_s: string, ...args: Args) => { calls.push([m, ...args]); return answers[m](...args); };
  }
  // The job reads are not calls a test counts.
  c.job = async (_s: string, id: string) => answers.job(id);
  return c as typeof c & { calls: typeof calls; answers: typeof answers };
}
// A separate maker, since the client's own job method answers the window's reads.
function jobMaker() {
  let n = 0;
  const queues = new Map<string, Array<Record<string, unknown>>>();
  return {
    start: (kind: string, ...steps: Array<Record<string, unknown>>) => {
      const id = `j${++n}`;
      queues.set(id, steps.map((s) => ({ id, kind, startedAt: 0, step: null, abortable: true, confirmAbort: kind.startsWith('branch-'), state: 'succeeded', ...s })));
      return { jobId: id };
    },
    read: (id: string) => { const q = queues.get(id)!; return q.length > 1 ? q.shift() : q[0]; },
  };
}
let api: Record<string, (...args: Args) => unknown> = {};
const written: string[] = [];
function Host(p: { client: unknown; readOnly?: boolean; repo?: string; store?: unknown }) {
  const w = useGitWrites({
    sessionId: 's1', client: p.client as never, repo: p.repo ?? '', readOnly: p.readOnly ?? false, submodule: false, head: H,
    onWritten: (k: string) => written.push(k), timing: { pollMs: 5, slowMs: 60 }, store: p.store as never,
  });
  api = w as never;
  return React.createElement('div', null, w.element);
}
async function host(client: unknown, extra: Record<string, unknown> = {}) {
  const jm = jobMaker();
  (client as { answers: Record<string, (...a: Args) => unknown> }).answers.job ??= (id) => jm.read(id as string);
  const r = await render(React.createElement(Host, { client, ...extra }));
  return { ...r, jm };
}
const ask = () => document.querySelector('.git-ask') as HTMLElement | null;
const askText = () => ask()?.textContent ?? '';
const notes = () => document.querySelector('.git-notes')?.textContent ?? '';
const btn = (label: string, scope: ParentNode = document) => [...scope.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
const click = (b: HTMLElement | undefined) => act(async () => { assert.ok(b, 'button found'); b!.click(); });
const call = (c: { calls: Array<[string, ...Args]> }, m: string) => c.calls.filter(([x]) => x === m);
const TARGET = { ref: 'refs/heads/feat', sha: 'f'.repeat(40), branch: 'feat', branchSha: 'f'.repeat(40), create: false, upstream: null, upstreamDiffers: false, worktree: null };
const CHECK = { head: { ref: 'refs/heads/main', sha: H }, target: TARGET, changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, total: 0 }, submodules: [] as string[], operation: null as string | null, detachedUnreachable: false, agents: [] as Array<{ sessionId: string; name: string }>, token: 't1' };
const SWITCHED = { branch: 'feat', head: { ref: 'refs/heads/feat', sha: 'f'.repeat(40) } };

// @req FR-GIT-017
// @req NFR-GIT-003
test('FR-GIT-017 AC-3, AC-4, NFR-GIT-003 AC-2: changes ask carry, stash or cancel; Cancel has the focus and Escape cancels; a stash is left alone', async () => {
  const c = fakeClient();
  const { jm } = await host(c);
  c.answers.switchCheck = () => ({ ...CHECK, changes: { staged: 1, unstaged: 1, untracked: 1, conflicted: 0, total: 3 } });
  c.answers.switchBranch = () => jm.start('branch-switch', { state: 'running', step: 'stash' }, { result: { ...SWITCHED, stash: { sha: 's'.repeat(40), message: 'On main: 12:00' } } });
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(10);
  assert.match(askText(), /There are 3 uncommitted changes/);
  assert.equal(document.activeElement?.textContent, 'Cancel', 'Cancel has the focus');
  await key(document.activeElement!, 'Escape');
  await wait(10);
  assert.equal(ask(), null, 'Escape cancels');
  assert.equal(call(c, 'switchBranch').length, 0);
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(10);
  await click(btn('Stash, then switch', ask()!));
  await wait(80);
  assert.deepEqual(call(c, 'switchBranch')[0][1], { ref: 'refs/heads/feat', sha: 'f'.repeat(40), head: H, token: 't1', mode: 'stash' });
  assert.match(notes(), /Switched to feat\./);
  assert.match(notes(), /not applied again: “On main: 12:00” \(sssssss\)/);
  assert.ok(written.includes('branch-switch'), 'the window reads again');
});

// @req FR-GIT-017
test('FR-GIT-017 AC-3, REL-GIT-001 AC-2: nothing to ask switches at once; a STALE answer checks and asks again', async () => {
  const c = fakeClient();
  const { jm } = await host(c);
  let k = 0;
  c.answers.switchCheck = () => ({ ...CHECK, token: `t${++k}` });
  c.answers.switchBranch = (body) => ((body as { token: string }).token === 't1'
    ? jm.start('branch-switch', { state: 'failed', error: { code: 'STALE' } })
    : jm.start('branch-switch', { result: SWITCHED }));
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(120);
  assert.equal(ask(), null, 'nothing was asked');
  assert.deepEqual(call(c, 'switchBranch').map((x) => (x[1] as { token: string }).token), ['t1', 't2']);
  assert.match(notes(), /Switched to feat\./);
});

// @req FR-GIT-017
test('FR-GIT-017 AC-6 ~ AC-9: a rebase in progress blocks with its reason; a commit only HEAD holds and running agents are confirmed first', async () => {
  const c = fakeClient();
  const { jm } = await host(c);
  c.answers.switchCheck = () => ({ ...CHECK, operation: 'rebase', target: { ...TARGET, worktree: 'D:/w2' } });
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(10);
  assert.match(askText(), /Cannot switch/);
  assert.match(askText(), /rebase/i);
  assert.match(askText(), /D:\/w2/);
  assert.equal(btn('Switch anyway', ask()!), undefined);
  await click(btn('Close', ask()!));
  c.answers.switchCheck = () => ({ ...CHECK, head: { ref: null, sha: H }, detachedUnreachable: true, agents: [{ sessionId: 's2', name: 'claude-2' }] });
  c.answers.switchBranch = () => jm.start('branch-switch', { result: SWITCHED });
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(10);
  assert.match(askText(), /The current commit can be lost/);
  assert.match(askText(), /hhhhhhh/);
  await click(btn('Switch anyway', ask()!));
  await wait(10);
  assert.match(askText(), /claude-2/);
  await click(btn('Switch anyway', ask()!));
  await wait(60);
  assert.equal((call(c, 'switchBranch')[0][1] as { mode: string }).mode, 'clean');
});

// @req FR-GIT-016
test('FR-GIT-016 AC-2 ~ AC-5: the name is trimmed, the switch is checked first, and a refused name shows inside the dialog, which stays open', async () => {
  const c = fakeClient();
  const { jm } = await host(c);
  c.answers.switchCheck = () => ({ ...CHECK, target: null, token: 'tn' });
  c.answers.createBranch = (body) => ((body as { name: string }).name === 'bad'
    ? jm.start('branch-create', { state: 'failed', error: { code: 'BRANCH_NAME_INVALID', detail: "fatal: 'bad' is not a valid branch name" } })
    : jm.start('branch-create', { result: { branch: 'good', sha: 'g'.repeat(40), switched: true, upstream: { ref: 'origin/x', set: true }, head: { ref: 'refs/heads/good', sha: 'g'.repeat(40) } } }));
  await act(async () => { api.create({ start: 'refs/remotes/origin/x', startSha: 'x'.repeat(40), label: 'origin/x', tracks: 'origin/x' }); });
  await wait(10);
  assert.match(askText(), /Start point: origin\/x/);
  assert.match(askText(), /The new branch tracks origin\/x\./);
  const name = ask()!.querySelector('input[type="text"]') as HTMLInputElement;
  const sw = ask()!.querySelector('input[type="checkbox"]') as HTMLInputElement;
  assert.equal(sw.checked, true, 'AC-2: Switch after creating is on');
  await typeInto(name, '  bad  ');
  await click(btn('Create', ask()!));
  await wait(80);
  assert.deepEqual(call(c, 'switchCheck')[0][1], null, 'AC-4: the switch check of a new branch');
  assert.deepEqual(call(c, 'createBranch')[0][1], { name: 'bad', start: 'refs/remotes/origin/x', startSha: 'x'.repeat(40), head: H, switch: { token: 'tn', mode: 'clean' } });
  assert.ok(ask(), 'AC-3: the dialog stays open');
  assert.match(askText(), /is not a valid branch name/);
  await typeInto(name, 'good');
  await click(btn('Create', ask()!));
  await wait(80);
  assert.equal(ask(), null, 'closed after it was made');
  assert.match(notes(), /Created good at ggggggg and switched to it\./);
  assert.match(notes(), /origin\/x/);
});

// @req FR-GIT-018
test('FR-GIT-018 AC-3, AC-4, AC-7: commits only on the branch take a second, dangerous confirmation; the notice restores the branch', async () => {
  const c = fakeClient();
  const { jm } = await host(c);
  const commit = (s: string, subject: string) => ({ sha: s.repeat(40), parents: [], author: 'a', email: '', time: 1, subject, refs: [] });
  c.answers.deleteCheck = () => ({ name: 'old', sha: 'o'.repeat(40), unique: 2, commits: [commit('1', 'one'), commit('2', 'two')], upstream: { ref: 'refs/remotes/origin/old', name: 'origin/old', gone: false, ahead: 0, behind: 0 }, base: false });
  c.answers.deleteBranch = () => jm.start('branch-delete', { result: { branch: 'old', sha: 'o'.repeat(40), upstream: { remote: 'origin', merge: 'refs/heads/old' } } });
  c.answers.summary = () => ({ repo: true, head: 'n'.repeat(40) });
  c.answers.restoreBranch = () => jm.start('branch-restore', { result: { branch: 'old', sha: 'o'.repeat(40), upstream: { remote: 'origin', merge: 'refs/heads/old', set: true } } });
  await act(async () => { api.remove({ name: 'old', ref: 'refs/heads/old' }); });
  await wait(10);
  assert.match(askText(), /Delete branch old/);
  assert.match(askText(), /1111111 one/);
  assert.match(askText(), /Upstream: origin\/old/);
  assert.equal(document.activeElement?.textContent, 'Cancel');
  await click(btn('Next', ask()!));
  await wait(10);
  assert.match(askText(), /Force delete old/);
  assert.equal(document.activeElement?.textContent, 'Cancel', 'AC-4: the dangerous button is not the default');
  await click(btn('Force delete', ask()!));
  await wait(60);
  assert.deepEqual(call(c, 'deleteBranch')[0][1], { name: 'old', sha: 'o'.repeat(40), unique: 2, head: H });
  assert.match(notes(), /Deleted old; it was at ooooooo\./);
  await click(btn('Restore'));
  await wait(60);
  assert.deepEqual(call(c, 'restoreBranch')[0][1], { name: 'old', sha: 'o'.repeat(40), head: 'n'.repeat(40), upstream: { remote: 'origin', merge: 'refs/heads/old' } });
  assert.match(notes(), /Restored old at ooooooo\./);
});

// @req FR-GIT-022
test('FR-GIT-022 AC-3, AC-4, AC-6, AC-9: the remote delete shows what it removes, needs the name typed, and offers prune when the branch is already gone', async () => {
  const c = fakeClient();
  const { jm } = await host(c);
  c.answers.remoteDeleteCheck = () => ({ remote: 'origin', name: 'feat/a', ref: 'refs/remotes/origin/feat/a', sha: 'r'.repeat(40), subject: 'subj', upstreamOf: ['feat/a'], unique: 0, commits: [] });
  let gone = true;
  c.answers.remoteBranch = (action) => (action === 'remote-delete'
    ? (gone ? jm.start('remote-branch-delete', { state: 'failed', error: { code: 'REMOTE_GONE' } }) : jm.start('remote-branch-delete', { result: { remote: 'origin', branch: 'feat/a', sha: 'r'.repeat(40) } }))
    : jm.start(action === 'remote-prune' ? 'remote-branch-prune' : 'remote-branch-restore', { result: { remote: 'origin', branch: 'feat/a', sha: 'r'.repeat(40) } }));
  c.answers.summary = () => ({ repo: true, head: H });
  const run = async () => {
    await act(async () => { api.removeRemote({ name: 'origin/feat/a', ref: 'refs/remotes/origin/feat/a' }); });
    await wait(10);
    assert.match(askText(), /as of the last fetch/);
    assert.match(askText(), /rrrrrrr subj/);
    assert.match(askText(), /pull request/i);
    await click(btn('Next', ask()!));
    await wait(10);
    const go = btn('Delete on the remote', ask()!)!;
    assert.equal(go.disabled, true, 'AC-4: off until the name is typed');
    assert.equal(document.activeElement?.textContent, 'Cancel');
    await typeInto(ask()!.querySelector('input[type="text"]') as HTMLInputElement, 'feat/a');
    assert.equal(go.disabled, false);
    await click(go);
    await wait(60);
  };
  await run();
  assert.deepEqual(call(c, 'remoteBranch')[0].slice(1, 3), ['remote-delete', { ref: 'refs/remotes/origin/feat/a', sha: 'r'.repeat(40), head: H }]);
  await click(btn('Remove only the remote-tracking ref'));
  await wait(60);
  assert.equal(call(c, 'remoteBranch')[1][1], 'remote-prune');
  assert.match(notes(), /Removed the remote-tracking ref origin\/feat\/a\./);
  gone = false;
  await run();
  await click(btn('Restore'));
  await wait(60);
  assert.deepEqual(call(c, 'remoteBranch').at(-1)!.slice(1, 3), ['remote-restore', { ref: 'refs/remotes/origin/feat/a', sha: 'r'.repeat(40), head: H }]);
  assert.match(notes(), /Pushed feat\/a back to origin at rrrrrrr\./);
});

// @req FR-GIT-024
test('FR-GIT-024 AC-2, AC-7, AC-8, AC-9: the targets with Submodules of submodules too on by default; progress; a result per submodule and Fetch again', async () => {
  const c = fakeClient();
  await host(c);
  c.answers.submoduleCheck = () => ({ repo: '', token: 'st', agents: [{ sessionId: 's2', name: 'agent-1' }], targets: [
    { path: 'libs/a', name: 'a', recorded: 'd'.repeat(40), condition: 'ready', head: 'c'.repeat(40), branch: 'main' },
    { path: 'libs/b', name: 'b', recorded: null, condition: 'uninitialized', skip: 'REPO_BUSY' },
  ] });
  let hold = true;
  c.answers.updateSubmodules = () => ({ jobId: 'sj' });
  c.answers.job = () => (hold
    ? { id: 'sj', kind: 'submodule-update', state: 'running', step: 'fetch', done: 1, total: 2, current: 'libs/a', startedAt: 0, abortable: true, confirmAbort: false }
    : { id: 'sj', kind: 'submodule-update', state: 'succeeded', step: null, startedAt: 0, abortable: false, confirmAbort: false, result: { submodules: [
      { path: 'libs/a', name: 'a', outcome: 'success', recorded: 'd'.repeat(40) },
      { path: 'libs/c', name: 'c', outcome: 'failed', reason: 'GIT_FAILED', message: 'fatal: no', recorded: 'e'.repeat(40), incomplete: true },
    ] } });
  await act(async () => { api.submodules({ repo: '', all: true }); });
  await wait(10);
  assert.match(askText(), /Initialize and update all submodules/);
  assert.match(askText(), /libs\/a/);
  assert.match(askText(), /agent-1/);
  const rec = ask()!.querySelector('input[type="checkbox"]') as HTMLInputElement;
  assert.equal(rec.checked, true, 'AC-2: on by default');
  assert.equal(document.activeElement?.textContent, 'Cancel');
  await act(async () => { rec.click(); });
  await click(btn('Run', ask()!));
  await wait(30);
  assert.deepEqual(call(c, 'updateSubmodules')[0].slice(1), [{ all: true, recursive: false, token: 'st' }, undefined]);
  assert.match(document.querySelector('.git-jobs')?.textContent ?? '', /libs\/a/, 'AC-7: the path being fetched');
  hold = false;
  await wait(60);
  assert.equal(document.querySelector('.git-jobs'), null);
  assert.match(notes(), /libs\/c/);
  assert.match(notes(), /fatal: no/);
  assert.ok(written.includes('submodule-update'));
  await click(btn('Fetch libs/c again'));
  await wait(10);
  assert.deepEqual(call(c, 'submoduleCheck').at(-1)!.slice(1), [{ repo: 'libs/c', all: false }]);
});

// @req REL-GIT-001
test('REL-GIT-001 AC-1, AC-3, AC-4: a busy repository is reported; past the slow mark Stop warns and confirms; lock files are named', async () => {
  const c = fakeClient();
  await host(c);
  c.answers.switchCheck = () => CHECK;
  c.answers.switchBranch = () => { throw new GitApiError('REPO_BUSY', 409); };
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(10);
  assert.match(notes(), /Another write is running in this repository/);
  let state = 'running';
  c.answers.switchBranch = () => ({ jobId: 'long' });
  c.answers.job = () => ({ id: 'long', kind: 'branch-switch', state, step: 'switch', startedAt: 0, abortable: true, confirmAbort: true, ...(state === 'aborted' ? { lockFiles: ['D:/r/.git/index.lock'] } : {}) });
  c.answers.abortJob = () => { state = 'aborted'; return {}; };
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(20);
  assert.equal(btn('Stop'), undefined, 'not before the slow mark');
  await wait(80);
  assert.match(document.querySelector('.git-jobs')?.textContent ?? '', /Still running/);
  await click(btn('Stop'));
  await wait(10);
  assert.match(askText(), /half changed/);
  assert.equal(document.activeElement?.textContent, 'Cancel');
  await click(btn('Stop', ask()!));
  await wait(60);
  assert.deepEqual(call(c, 'abortJob')[0].slice(1), ['long', true]);
  assert.match(notes(), /The write was stopped/);
  assert.match(notes(), /index\.lock/);
  c.answers.job = () => ({ id: 'long', kind: 'branch-switch', state: 'failed', step: null, startedAt: 0, abortable: false, confirmAbort: true, error: { code: 'GIT_LOCKED', detail: 'D:/r/.git/index.lock' } });
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(60);
  assert.match(notes(), /holds a lock/);
});

// @req FR-GIT-017
// @req REL-GIT-001
test('FR-GIT-017 AC-4, REL-GIT-001 AC-4: a stash made before a switch that failed or was stopped is reported; a stop says where HEAD is', async () => {
  const c = fakeClient();
  const { jm } = await host(c);
  const kept = { stash: { sha: 's'.repeat(40), message: 'BuilderGate main 12:00' } };
  c.answers.switchCheck = () => ({ ...CHECK, changes: { staged: 0, unstaged: 1, untracked: 0, conflicted: 0, total: 1 } });
  c.answers.switchBranch = () => jm.start('branch-switch', { state: 'failed', error: { code: 'GIT_LOCKED', detail: 'D:/r/.git/index.lock' }, kept });
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(10);
  await click(btn('Stash, then switch', ask()!));
  await wait(80);
  assert.match(notes(), /holds a lock/);
  assert.match(notes(), /BuilderGate main 12:00.*sssssss/);
  c.answers.switchBranch = () => jm.start('branch-switch', { state: 'aborted', kept, allEnded: false, after: { head: { ref: 'refs/heads/main', sha: H } } });
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(10);
  await click(btn('Stash, then switch', ask()!));
  await wait(80);
  assert.match(notes(), /The write was stopped/);
  assert.match(notes(), /HEAD is now at main \(hhhhhhh\)/);
  assert.match(notes(), /may still be running/);
  assert.equal((notes().match(/sssssss/g) ?? []).length, 2, 'each notice names the stash');
});

// @req FR-GIT-016
test('FR-GIT-016 AC-3, REL-GIT-001 AC-2: after STALE the dialog reads the start branch and HEAD again, so Create can go on', async () => {
  const c = fakeClient();
  const { jm } = await host(c);
  c.answers.summary = () => ({ repo: true, head: 'n'.repeat(40) });
  c.answers.branches = () => ({ head: { branch: 'main', detached: false, sha: 'n'.repeat(40) }, remote: [], local: [
    { name: 'feat', ref: 'refs/heads/feat', sha: 'y'.repeat(40), subject: 's', time: 1, current: false, upstream: null, worktree: null },
  ] });
  c.answers.createBranch = (body) => ((body as { startSha: string }).startSha === 'x'.repeat(40)
    ? jm.start('branch-create', { state: 'failed', error: { code: 'STALE' } })
    : jm.start('branch-create', { result: { branch: 'n1', sha: 'y'.repeat(40), switched: false } }));
  await act(async () => { api.create({ start: 'refs/heads/feat', startSha: 'x'.repeat(40), label: 'feat', tracks: null }); });
  await wait(10);
  await typeInto(ask()!.querySelector('input[type="text"]') as HTMLInputElement, 'n1');
  await act(async () => { (ask()!.querySelector('input[type="checkbox"]') as HTMLInputElement).click(); });
  await click(btn('Create', ask()!));
  await wait(80);
  assert.match(askText(), /The repository changed/);
  await click(btn('Create', ask()!));
  await wait(80);
  const sent = call(c, 'createBranch').map((x) => x[1] as { startSha: string; head: string });
  assert.deepEqual(sent.map((b) => [b.startSha.slice(0, 1), b.head.slice(0, 1)]), [['x', 'h'], ['y', 'n']]);
  assert.equal(ask(), null, 'made on the second try');
});

// @req FR-GIT-022
test('FR-GIT-022 AC-8, AC-9: a delete only some push URLs took names the others and still offers Restore', async () => {
  const c = fakeClient();
  const { jm } = await host(c);
  c.answers.remoteDeleteCheck = () => ({ remote: 'origin', name: 'feat/a', ref: 'refs/remotes/origin/feat/a', sha: 'r'.repeat(40), subject: 'subj', upstreamOf: [], unique: 0, commits: [] });
  c.answers.remoteBranch = (action) => (action === 'remote-delete'
    ? jm.start('remote-branch-delete', { state: 'failed', error: { code: 'REMOTE_PARTIAL', detail: 'rejected', data: { cause: 'REMOTE_REJECTED', urls: [{ url: 'https://a', sha: null }, { url: 'https://b', sha: 'r'.repeat(40) }] } } })
    // The URL that kept the branch refuses the restore; every URL has it at the sha again.
    : jm.start('remote-branch-restore', { state: 'failed', error: { code: 'REMOTE_PARTIAL', detail: 'stale info', data: { cause: 'REMOTE_REJECTED', sha: 'r'.repeat(40), urls: [{ url: 'https://a', sha: 'r'.repeat(40) }, { url: 'https://b', sha: 'r'.repeat(40) }] } } }));
  c.answers.summary = () => ({ repo: true, head: H });
  await act(async () => { api.removeRemote({ name: 'origin/feat/a', ref: 'refs/remotes/origin/feat/a' }); });
  await wait(10);
  await click(btn('Next', ask()!));
  await wait(10);
  await typeInto(ask()!.querySelector('input[type="text"]') as HTMLInputElement, 'feat/a');
  await click(btn('Delete on the remote', ask()!));
  await wait(60);
  assert.match(notes(), /Only some of the remote's push URLs/);
  assert.match(notes(), /https:\/\/b/);
  assert.match(notes(), /rrrrrrr/);
  await click(btn('Restore'));
  await wait(60);
  assert.deepEqual(call(c, 'remoteBranch').at(-1)!.slice(1, 3), ['remote-restore', { ref: 'refs/remotes/origin/feat/a', sha: 'r'.repeat(40), head: H }]);
  assert.match(notes(), /Pushed feat\/a back to origin at rrrrrrr\./, 'every URL has the branch again');
  assert.ok(!btn('Restore'), 'the notice with Restore closed');
});

// @req FR-GIT-023
test('FR-GIT-023 AC-1: nothing writes into a read-only repository', async () => {
  const c = fakeClient();
  await host(c, { readOnly: true });
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(10);
  assert.equal(c.calls.length, 0);
  assert.match(notes(), /only reads it/);
});

// @req FR-GIT-018
// @req REL-GIT-001
test('FR-GIT-018 AC-7, REL-GIT-001 AC-4, AC-7: with the window\'s kept store, a write in progress, its Stop and a Restore notice stay when the window is drawn again; the job is followed by its ID', async () => {
  const c = fakeClient();
  const store = createGitWritesStore();
  try {
    let state = 'running';
    let reads = 0;
    c.answers.job = () => { reads += 1; return { id: 'long', kind: 'branch-switch', state, step: 'switch', startedAt: 0, abortable: true, confirmAbort: true, ...(state === 'succeeded' ? { result: SWITCHED } : {}) }; };
    c.answers.switchCheck = () => CHECK;
    c.answers.switchBranch = () => ({ jobId: 'long' });
    const first = await host(c, { store });
    await act(async () => { api.switchTo('refs/heads/feat'); });
    await wait(100);
    assert.ok(btn('Stop'), 'Stop past the slow mark');
    // Minimized, or another workspace: the window is not drawn.
    await first.cleanup();
    await wait(20);
    await host(c, { store });
    assert.match(document.querySelector('.git-jobs')?.textContent ?? '', /Still running/, 'REL-GIT-001 AC-4: the write in progress is still shown');
    assert.ok(btn('Stop'), 'with its Stop');
    const before = reads;
    await wait(30);
    assert.ok(reads > before, 'REL-GIT-001 AC-7: the job is still read by its ID');
    state = 'succeeded';
    await wait(40);
    assert.match(notes(), /Switched to feat\./);
    assert.equal(document.querySelector('.git-jobs'), null);
    // FR-GIT-018 AC-7: the Restore notice stays until it is closed.
    c.answers.deleteCheck = () => ({ name: 'old', sha: 'o'.repeat(40), unique: 0, commits: [], upstream: null, base: false });
    c.answers.deleteBranch = () => ({ jobId: 'del' });
    c.answers.job = () => ({ id: 'del', kind: 'branch-delete', state: 'succeeded', step: null, startedAt: 0, abortable: false, confirmAbort: true, result: { branch: 'old', sha: 'o'.repeat(40), upstream: null } });
    await act(async () => { api.remove({ name: 'old', ref: 'refs/heads/old' }); });
    await wait(10);
    await click(btn('Delete', ask()!));
    await wait(40);
    assert.match(notes(), /Deleted old; it was at ooooooo\./);
    for (const c2 of [...mounted]) await c2();
    await host(c, { store });
    assert.match(notes(), /Deleted old; it was at ooooooo\./, 'the notice is back with the window');
    assert.ok(btn('Restore'), 'with Restore');
  } finally {
    disposeGitWritesStore(store);
  }
});

// @req REL-GIT-001
test('REL-GIT-001 AC-7: closing the window disposes its kept store, and the job is no longer read', async () => {
  const c = fakeClient();
  const store = createGitWritesStore();
  let reads = 0;
  c.answers.job = () => { reads += 1; return { id: 'long', kind: 'branch-switch', state: 'running', step: 'switch', startedAt: 0, abortable: true, confirmAbort: true }; };
  c.answers.switchCheck = () => CHECK;
  c.answers.switchBranch = () => ({ jobId: 'long' });
  const r = await host(c, { store });
  await act(async () => { api.switchTo('refs/heads/feat'); });
  await wait(20);
  await r.cleanup();
  disposeGitWritesStore(store);
  await wait(10);
  const after = reads;
  await wait(40);
  assert.equal(reads, after);
});
