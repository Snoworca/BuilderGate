// FR-MEM-015, FR-MEM-016: the lead replacement approval dialog, rendered under jsdom with the
// screen clock faked. Runs through test:unit:session-roles (tsx + asset stubs).
// docs/design/lead-session-crown.html ④
// @req FR-MEM-015 FR-MEM-016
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
const { LeadTakeoverDialog } = await import('../../src/components/SessionRoles/LeadTakeoverDialog.tsx');
type TakeoverView = import('../../src/components/SessionRoles/roleModel.ts').TakeoverView;
type PendingApproval = import('../../src/components/SessionRoles/roleTypes.ts').PendingApproval;

const ref = (sessionKey: string, alias: string, tabOpen = true) => ({ sessionKey, alias, workspaceId: 'w1', workspaceName: 'Project A', tabOpen });
const REQUESTER_KEY = '7f3a91d2-55aa-4c0e-b1f1-0d3e2a6bc21e';
const LEAD_KEY = 'a9d04411-0000-4000-8000-00000c3d4b17';
const CANDIDATE_KEY = '5c71aaaa-0000-4000-8000-0000000ee803';

function approval(overrides: Partial<PendingApproval> = {}): PendingApproval {
  return {
    approvalId: 'a1',
    requestedBy: ref(REQUESTER_KEY, 'coord-api'),
    candidate: ref(CANDIDATE_KEY, 'worker-3'),
    currentLead: ref(LEAD_KEY, 'orchestrator'),
    reason: null,
    replacedLead: 'regular',
    createdAt: '2026-11-30T00:00:00.000Z',
    expiresAt: '2026-11-30T00:01:00.000Z',
    remainingMs: 60_000,
    ...overrides,
  };
}

function view(overrides: Partial<TakeoverView> = {}, approvalOverrides: Partial<PendingApproval> = {}): TakeoverView {
  return {
    approval: approval(approvalOverrides), phase: 'open', staleReason: null,
    deadline: 60_000, totalMs: 60_000, queuedCount: 0, busy: false, error: null,
    ...overrides,
  };
}

const COLORS: Record<string, string> = { [REQUESTER_KEY]: 'rgb(58, 155, 224)', [LEAD_KEY]: 'rgb(232, 163, 61)', [CANDIDATE_KEY]: 'rgb(180, 142, 173)' };

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => { for (const c of [...mounted]) await c(); });

async function render(takeover: TakeoverView, now = 8_000) {
  const calls: string[] = [];
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let clockValue = now;
  const element = (value: TakeoverView) => React.createElement(LeadTakeoverDialog, {
    takeover: value,
    colorOf: (key: string) => COLORS[key] ?? null,
    onApprove: () => calls.push('approve'),
    onReject: () => calls.push('reject'),
    onAcknowledge: () => calls.push('acknowledge'),
    clock: () => clockValue,
  });
  await act(async () => { root.render(element(takeover)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
  const dialog = () => document.querySelector('[role="alertdialog"]') as HTMLElement;
  const buttons = () => [...dialog().querySelectorAll('.window-dialog-body button')] as HTMLButtonElement[];
  const rerender = async (value: TakeoverView, at?: number) => {
    if (at !== undefined) clockValue = at;
    await act(async () => { root.render(element(value)); });
  };
  return { calls, cleanup, dialog, buttons, rerender, setClock: (at: number) => { clockValue = at; } };
}

const cards = (dialog: HTMLElement) => [...dialog.querySelectorAll('.lead-takeover-card')] as HTMLElement[];
const text = (el: Element | null | undefined) => (el?.textContent ?? '').trim();

// @req FR-MEM-015 AC-1
test('FR-MEM-015 AC-1: a modal alert dialog with the title, no close button', async () => {
  const { dialog } = await render(view());
  assert.ok(dialog(), 'role="alertdialog"');
  assert.equal(dialog().getAttribute('aria-modal'), 'true');
  assert.equal(text(dialog().querySelector('.window-dialog-title')), 'Replace the lead session?');
  assert.equal(dialog().querySelector('.window-dialog-close'), null);
  assert.equal(text(dialog().querySelector('.lead-takeover-message')), en['sessionRole.takeover.message']);
});

// @req FR-MEM-015 AC-2
test('FR-MEM-015 AC-2: three cards - who asked, the lead now and the new lead - each with colour, names and the short key', async () => {
  const { dialog } = await render(view());
  const rows = [...dialog().querySelectorAll('.lead-takeover-who dt')].map(text);
  assert.deepEqual(rows, ['Requested by', 'Current lead', 'New lead']);
  const [requester, lead, candidate] = cards(dialog());
  assert.equal(text(requester.querySelector('.lead-takeover-card-name')), 'coord-api');
  assert.equal(text(requester.querySelector('.lead-takeover-card-workspace')), 'Project A');
  assert.equal(text(requester.querySelector('.lead-takeover-card-key')), '7f3a…c21e');
  assert.equal(requester.querySelector('.lead-takeover-card-key')?.getAttribute('title'), REQUESTER_KEY);
  assert.equal((requester.querySelector('.lead-takeover-card-color') as HTMLElement).style.backgroundColor, COLORS[REQUESTER_KEY]);
  const verified = requester.querySelector('.lead-takeover-card-verified');
  assert.equal(text(verified), 'Verified');
  assert.equal(verified?.getAttribute('title'), en['sessionRole.takeover.verifiedHint']);
  assert.equal(lead.querySelector('.lead-takeover-card-verified'), null, 'only the requester is verified');
  assert.equal(candidate.querySelector('.lead-takeover-card-verified'), null);
  assert.ok(lead.querySelector('.lead-takeover-card-crown'), 'the current lead wears the crown');
  assert.equal(text(lead.querySelector('.lead-takeover-card-name')), 'orchestrator');
  assert.equal(text(candidate.querySelector('.lead-takeover-card-name')), 'worker-3');
  assert.ok(candidate.classList.contains('lead-takeover-card-candidate'));
});

// @req FR-MEM-015 AC-3
test('FR-MEM-015 AC-3: a session that asks for itself still gets two cards', async () => {
  const { dialog } = await render(view({}, { candidate: ref(REQUESTER_KEY, 'coord-api') }));
  const [requester, , candidate] = cards(dialog());
  assert.equal(cards(dialog()).length, 3);
  assert.equal(text(requester.querySelector('.lead-takeover-card-name')), 'coord-api');
  assert.equal(text(candidate.querySelector('.lead-takeover-card-name')), 'coord-api');
});

// @req FR-MEM-015 AC-4
test('FR-MEM-015 AC-4: one line says what the current lead becomes', async () => {
  const regular = await render(view());
  assert.equal(text(regular.dialog().querySelector('.lead-takeover-after')), 'If you replace it, orchestrator becomes a regular session.');
  await regular.cleanup();
  const coordinator = await render(view({}, { replacedLead: 'coordinator' }));
  assert.equal(text(coordinator.dialog().querySelector('.lead-takeover-after')), 'If you replace it, orchestrator becomes a coordinator session.');
});

// @req FR-MEM-015 AC-5
test('FR-MEM-015 AC-5: the agent\'s reason is labelled and shown as plain text; no reason, no box', async () => {
  const withReason = await render(view({}, { reason: '<b>x</b>' }));
  const reason = withReason.dialog().querySelector('.lead-takeover-reason') as HTMLElement;
  assert.equal(text(reason.querySelector('.lead-takeover-reason-label')), 'Reason from the agent');
  assert.equal(text(reason.querySelector('.lead-takeover-reason-text')), '<b>x</b>');
  assert.equal(reason.querySelector('b'), null, 'not read as HTML');
  await withReason.cleanup();
  const none = await render(view());
  assert.equal(none.dialog().querySelector('.lead-takeover-reason'), null);
});

// @req FR-MEM-015 AC-6
test('FR-MEM-015 AC-6: the seconds left, a shrinking bar, warning colours at 10 or less, read aloud at 30 and 10 only', async () => {
  const shown = await render(view(), 8_000); // 52 seconds left
  const left = () => shown.dialog().querySelector('.lead-takeover-left') as HTMLElement;
  const fill = () => shown.dialog().querySelector('.lead-takeover-fill') as HTMLElement;
  const live = () => shown.dialog().querySelector('[aria-live]') as HTMLElement;
  assert.equal(text(left()), 'Rejects automatically in 52 seconds');
  assert.equal(left().getAttribute('aria-live'), null, 'the ticking text is not a live region');
  assert.equal(fill().style.width, '87%');
  assert.equal(fill().classList.contains('lead-takeover-fill-low'), false);
  assert.equal(text(live()), '');
  // A second later the text follows the screen clock on its own.
  shown.setClock(9_000);
  await act(async () => { await new Promise((r) => setTimeout(r, 1_100)); });
  assert.equal(text(left()), 'Rejects automatically in 51 seconds');
  await shown.rerender(view(), 30_000);
  assert.equal(text(live()), 'Rejects automatically in 30 seconds');
  await shown.rerender(view(), 51_000);
  assert.equal(text(left()), 'Rejects automatically in 9 seconds');
  assert.ok(left().classList.contains('lead-takeover-left-low'));
  assert.ok(fill().classList.contains('lead-takeover-fill-low'));
  await shown.rerender(view(), 50_000);
  assert.equal(text(live()), 'Rejects automatically in 10 seconds');
  await shown.rerender(view(), 59_200);
  assert.equal(text(left()), 'Rejects automatically in 1 second', 'the singular form');
});

// @req FR-MEM-015 AC-7
test('FR-MEM-015 AC-7: other waiting requests are counted in the title bar', async () => {
  const one = await render(view({ queuedCount: 1 }));
  assert.equal(text(one.dialog().querySelector('.lead-takeover-queued')), '1 request waiting');
  await one.rerender(view({ queuedCount: 3 }));
  assert.equal(text(one.dialog().querySelector('.lead-takeover-queued')), '3 requests waiting');
  await one.rerender(view({ queuedCount: 0 }));
  assert.equal(one.dialog().querySelector('.lead-takeover-queued'), null);
});

// @req FR-MEM-016 AC-1 AC-3
test('FR-MEM-016 AC-1 AC-3: Reject comes first and holds the focus; each button sends its own decision', async () => {
  const shown = await render(view());
  const [reject, approve] = shown.buttons();
  assert.equal(text(reject), 'Reject');
  assert.equal(text(approve), 'Replace');
  assert.equal(document.activeElement, reject, 'the first focus is Reject, so Enter rejects');
  reject.click();
  approve.click();
  assert.deepEqual(shown.calls, ['reject', 'approve']);
});

// @req FR-MEM-016 AC-2
test('FR-MEM-016 AC-2: Esc rejects; nothing closes the dialog without a decision', async () => {
  const shown = await render(view());
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.deepEqual(shown.calls, ['reject']);
  assert.equal(shown.dialog().querySelector('.window-dialog-close'), null);
});

// @req FR-MEM-016
test('FR-MEM-016: while a decision is on its way the buttons wait; a failure is shown in the dialog', async () => {
  const shown = await render(view({ busy: true }));
  assert.ok(shown.buttons().every((b) => b.disabled));
  await shown.rerender(view({ error: 'Network down' }));
  assert.ok(shown.buttons().every((b) => !b.disabled));
  assert.equal(text(shown.dialog().querySelector('[role="alert"]')), 'Network down');
});

// @req FR-MEM-016 AC-4 AC-6
test('FR-MEM-016 AC-4 AC-6: a stale request shows why and only an OK button', async () => {
  const closed = await render(view({ phase: 'stale', staleReason: 'candidate-closed' }));
  assert.equal(text(closed.dialog().querySelector('.lead-takeover-banner')), en['sessionRole.takeover.stale.candidateClosed']);
  assert.deepEqual(closed.buttons().map(text), ['OK']);
  assert.equal(text(closed.dialog().querySelector('.lead-takeover-left')), en['sessionRole.takeover.staleNote']);
  const candidate = cards(closed.dialog())[2];
  assert.ok(candidate.classList.contains('lead-takeover-card-closed'));
  assert.equal(text(candidate.querySelector('.lead-takeover-card-gone')), 'Closed');
  assert.equal(closed.dialog().querySelector('.lead-takeover-fill'), null, 'no countdown');
  assert.equal(closed.dialog().querySelector('.lead-takeover-card-verified') === null, true, 'the verified mark belongs to a live request');
  assert.equal(document.activeElement, closed.buttons()[0]);
  closed.buttons()[0].click();
  assert.deepEqual(closed.calls, ['acknowledge']);
  await closed.cleanup();
  const changed = await render(view({ phase: 'stale', staleReason: 'lead-changed' }));
  assert.equal(text(changed.dialog().querySelector('.lead-takeover-banner')), en['sessionRole.takeover.stale.leadChanged']);
});

// @req FR-MEM-016 AC-5 AC-6
test('FR-MEM-016 AC-5 AC-6: a timed-out request stays as a result with an OK button', async () => {
  const shown = await render(view({ phase: 'expired' }), 70_000);
  assert.equal(text(shown.dialog().querySelector('.lead-takeover-banner')), 'No answer in time, so the lead change request was rejected.');
  assert.equal(text(shown.dialog().querySelector('.lead-takeover-left')), 'The lead session did not change.');
  assert.deepEqual(shown.buttons().map(text), ['OK']);
  assert.equal(cards(shown.dialog()).length, 2, 'who asked and the lead, as in the design');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.deepEqual(shown.calls, ['acknowledge'], 'Esc confirms the result');
});
