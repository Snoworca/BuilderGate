// FR-MSG-018: the join contacts dialog, the room notice, the members panel's reasons and the acceptance card, rendered
// under jsdom. Run with tsx and the asset stub loader (npm run test:unit:messenger-dom).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  React, cleanupAll, fakeServer, focus, keyDown, render, renderMessenger, roomOf, roomRow, settle, stateOf, summaryOf, useFakeServer, view,
} from './msgrDomHarness.ts';
import type { MessengerState, RoomDetail } from '../../src/components/Messenger/messengerTypes.ts';

const { JoinContactsDialog } = await import('../../src/components/Messenger/JoinContactsDialog.tsx');
const { MessengerButton } = await import('../../src/components/Messenger/MessengerButton.tsx');

const SCOPE = 'Contacts can view and search the other PC\'s session list, ask to paste into its sessions, and exchange room messages.';
const RELAY = 'hong\'s PC keeps this room and passes the connection codes on without opening them.';

type JoinPerson = { node: string; state: 'waiting' | 'offline' | 'connecting' | 'done' | 'failed' | 'declined'; reason?: string; since: string };
const person = (node: string, state: JoinPerson['state'], reason?: string): JoinPerson => ({ node, state, since: '2026-11-28T10:00:00Z', ...(reason ? { reason } : {}) });

let restoreFetch = () => {};
let confirms = 0;
const realConfirm = view().confirm;
test.beforeEach(() => {
  confirms = 0;
  view().confirm = () => { confirms += 1; return true; };
});
test.afterEach(async () => { await cleanupAll(); restoreFetch(); restoreFetch = () => {}; view().confirm = realConfirm; });

const buttonNamed = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent?.trim() === label);
const click = async (element: HTMLElement | undefined) => {
  assert.ok(element, 'the control is there');
  await React.act(async () => { element!.click(); });
  await settle(20);
};
const text = () => document.body.textContent ?? '';
/** A person's row in the join contacts dialog. */
const jcRow = (node: string) => Array.from(document.querySelectorAll<HTMLElement>('.msgr-jc-person')).find((element) => element.querySelector('b')?.textContent === node);
/**
 * Asserts that `element` is absent. Never hand a rendered element to assert.equal: a failing assert.equal inspects its
 * actual value to a depth of 1000 with getters, and a React-rendered jsdom node reaches the whole fiber tree and window
 * through its __reactFiber$ key. That inspection grew one failing run past 4.5 GB. This reports the element's text instead.
 */
const assertAbsent = (element: Element | null | undefined, message: string) => {
  assert.ok(element === null || element === undefined, `${message} (found: ${JSON.stringify(element?.textContent ?? '')})`);
};

function dialogProps(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  return {
    calls,
    props: {
      roomName: 'Login API', hostNode: 'hong', hostOnline: true, people: ['hong', 'kim', 'choi', 'jung'], progress: null,
      onAdd: () => calls.push('add'), onLeave: () => calls.push('leave'), onSkip: () => calls.push('skip'),
      onRetry: async (node: string) => { calls.push(`retry:${node}`); }, onClose: () => calls.push('close'),
      ...overrides,
    },
  };
}

// @req FR-MSG-018 AC-1 AC-2 AC-5
test('FR-MSG-018 AC-1, AC-2, AC-5: the dialog lists the people, with Add to contacts as the default button, Leave room and a small Join without contacts link, and states the real scope and the relay', async () => {
  const { props } = dialogProps();
  await render(React.createElement(JoinContactsDialog, props));
  await settle(30);
  assert.ok(text().includes('Login API participants'));
  assert.ok(text().includes('This room has 4 participants who are not your contacts yet. Add them to your contacts?'));
  assert.deepEqual(Array.from(document.querySelectorAll('.msgr-jc-person b')).map((name) => name.textContent), ['hong', 'kim', 'choi', 'jung']);
  assert.ok(buttonNamed('Add to contacts')?.className.includes('ui-button-primary'), 'Add to contacts is the primary button');
  assert.ok(buttonNamed('Leave room')?.className.includes('ui-button-secondary'));
  assert.ok(buttonNamed('Join without contacts')?.classList.contains('msgr-link'), 'a small link, not a third button');
  assert.ok(text().includes(SCOPE), 'the contact scope as it is');
  assert.ok(text().includes(RELAY), 'the storage PC is named as the relay that does not open the codes');
  assert.equal(/MCP/u.test(text()), false, 'never "MCP tools"');
  assert.equal(document.activeElement?.textContent, 'Add to contacts', 'the default button has the focus');
  assertAbsent(document.querySelector('.window-dialog-close'), 'no way past the question but its three answers');
});

// @req FR-MSG-018 AC-8
test('FR-MSG-018 AC-8: Enter adds and Esc does not close the dialog', async () => {
  const { calls, props } = dialogProps();
  await render(React.createElement(JoinContactsDialog, props));
  await settle(30);
  await keyDown(document.body, 'Escape');
  assert.deepEqual(calls, [], 'Esc does nothing');
  assert.ok(text().includes('Login API participants'), 'the dialog stays');
  await keyDown(document.body, 'Enter');
  assert.deepEqual(calls, ['add']);
});

// @req FR-MSG-018 AC-9
test('FR-MSG-018 AC-9: on a narrow screen the dialog is a bottom sheet with the buttons stacked, the default one on top', async () => {
  const previous = Object.getOwnPropertyDescriptor(view(), 'innerWidth');
  Object.defineProperty(view(), 'innerWidth', { configurable: true, value: 640 });
  try {
    const { props } = dialogProps();
    await render(React.createElement(JoinContactsDialog, props));
    await settle(30);
    assert.ok(document.querySelector('.msgr-jc-sheet'), 'a bottom sheet');
    const actions = document.querySelector('.msgr-jc-actions');
    assert.ok(actions?.classList.contains('is-stacked'), 'buttons stacked');
    assert.deepEqual(Array.from(actions!.querySelectorAll('button')).map((button) => button.textContent), ['Add to contacts', 'Leave room', 'Join without contacts']);
  } finally {
    if (previous) Object.defineProperty(view(), 'innerWidth', previous);
  }
  await cleanupAll();
  const { props } = dialogProps();
  await render(React.createElement(JoinContactsDialog, props));
  await settle(30);
  assertAbsent(document.querySelector('.msgr-jc-sheet'), 'a window on a wide screen');
  assert.equal(document.querySelector('.msgr-jc-actions')?.classList.contains('is-stacked'), false);
});

// @req FR-MSG-018 AC-6 AC-7 AC-8
test('FR-MSG-018 AC-6, AC-7, AC-8: progress shows each person\'s state in the same dialog, a reason and Retry for a failure, PC off without Retry, a refusal without Retry', async () => {
  const { calls, props } = dialogProps({
    progress: [person('hong', 'done'), person('kim', 'failed', 'LAN_ADDRESS_DENIED'), person('choi', 'declined'), person('jung', 'offline'), person('seo', 'connecting'), person('yoon', 'waiting')],
  });
  await render(React.createElement(JoinContactsDialog, props));
  await settle(30);
  assert.ok(text().includes('Adding contacts'), 'still in progress');
  assert.ok(text().includes('1 of 6 done'));
  const row = (node: string) => Array.from(document.querySelectorAll<HTMLElement>('.msgr-jc-person')).find((element) => element.querySelector('b')?.textContent === node)!;
  assert.ok(row('hong').textContent?.includes('Now a contact'));
  assert.ok(row('seo').textContent?.includes('Connecting'));
  assert.ok(row('yoon').textContent?.includes('Waiting for acceptance'));
  assert.ok(row('jung').textContent?.includes('It continues when the PC is on. Nothing to do.'));
  assertAbsent(row('jung').querySelector('button'), 'PC off: no Retry');
  assert.ok(row('kim').textContent?.includes("This PC's address is not in the allow list of kim's PC."));
  assert.ok(row('choi').textContent?.includes('choi declined to be added as a contact.'));
  assertAbsent(row('choi').querySelector('button'), 'declined: no Retry');
  await click(row('kim').querySelector<HTMLButtonElement>('button') ?? undefined);
  assert.deepEqual(calls, ['retry:kim'], 'Retry asks that person only');
  assert.ok(document.querySelector('.window-dialog-close'), 'the progress can be closed; connecting goes on');
  await click(buttonNamed('Go to room'));
  assert.deepEqual(calls, ['retry:kim', 'close']);
});

// @req FR-MSG-018 AC-8
test('FR-MSG-018 AC-8: the result title once nobody waits, and the storage-PC-off notice while it is off', async () => {
  const { props } = dialogProps({ hostOnline: false, progress: [person('hong', 'done'), person('kim', 'failed', 'UNREACHABLE')] });
  await render(React.createElement(JoinContactsDialog, props));
  await settle(30);
  assert.ok(text().includes('Contact results'));
  assert.ok(text().includes('You can still talk in this room with the people who did not become contacts.'));
  assert.ok(text().includes("hong's PC is off. Adding contacts continues when it is on."));
});

// @req FR-MSG-018 AC-8 AC-10
test('FR-MSG-018 AC-8, AC-10: Enter on a focused Leave room or Join without contacts does not add', async () => {
  for (const label of ['Leave room', 'Join without contacts']) {
    const { calls, props } = dialogProps();
    await render(React.createElement(JoinContactsDialog, props));
    await settle(30);
    const control = buttonNamed(label);
    assert.ok(control, `${label} is there`);
    await focus(control!);
    assert.equal(document.activeElement === control, true, `${label} has the focus`);
    await keyDown(control!, 'Enter');
    assert.equal(calls.includes('add'), false, `Enter on a focused ${label} does not add (calls: ${calls.join(',')})`);
    await cleanupAll();
  }
});

// @req FR-MSG-018 AC-7
test('FR-MSG-018 AC-7: a person\'s Retry is disabled while it runs, and a refused Retry says why next to that person', async () => {
  let finish: (error?: Error) => void = () => undefined;
  let sent = 0;
  const { props } = dialogProps({
    progress: [person('kim', 'failed', 'UNREACHABLE'), person('jung', 'failed', 'UNREACHABLE')],
    onRetry: () => {
      sent += 1;
      return new Promise<void>((resolve, reject) => { finish = (error) => (error ? reject(error) : resolve()); });
    },
  });
  await render(React.createElement(JoinContactsDialog, props));
  await settle(30);
  const retryOf = (node: string) => jcRow(node)?.querySelector<HTMLButtonElement>('button') ?? undefined;
  await click(retryOf('kim'));
  assert.equal(retryOf('kim')?.disabled, true, 'that person\'s Retry waits for its answer');
  assert.equal(retryOf('jung')?.disabled, false, 'another person\'s Retry stays');
  await click(retryOf('kim'));
  assert.equal(sent, 1, 'no second request while the first runs');
  await React.act(async () => { finish(new Error('The room no longer exists.')); });
  await settle(20);
  assert.equal(jcRow('kim')?.querySelector('[role="alert"]')?.textContent ?? null, 'The room no longer exists.', 'the refusal shows next to kim');
  assert.equal(jcRow('jung')?.querySelector('[role="alert"]') === null, true, 'not next to jung');
  assert.equal(retryOf('kim')?.disabled, false, 'Retry can be pressed again');
});

// @req FR-MSG-018 AC-7
test('FR-MSG-018 AC-7: a refused Retry leaves once that person is no longer failed', async () => {
  const { props } = dialogProps({ progress: [person('kim', 'failed', 'UNREACHABLE')], onRetry: async () => { throw new Error('This person cannot be retried now.'); } });
  const { rerender } = await render(React.createElement(JoinContactsDialog, props));
  await settle(30);
  await click(jcRow('kim')?.querySelector<HTMLButtonElement>('button') ?? undefined);
  assert.equal(jcRow('kim')?.querySelector('[role="alert"]')?.textContent ?? null, 'This person cannot be retried now.', 'the refusal shows while kim is failed');
  await rerender(React.createElement(JoinContactsDialog, { ...props, progress: [person('kim', 'connecting')] }));
  assertAbsent(jcRow('kim')?.querySelector('[role="alert"]'), 'no refusal next to kim while connecting');
  await rerender(React.createElement(JoinContactsDialog, { ...props, progress: [person('kim', 'done')] }));
  assertAbsent(jcRow('kim')?.querySelector('[role="alert"]'), 'no refusal next to kim once done');
});

// ---------------------------------------------------------------- in the messenger window

const roomA = roomOf('a', 'Login API', {
  people: ['hong', 'lee', 'kim', 'park'].map((node) => ({ node, joinedAt: '2026-11-28T00:00:00Z', state: 'joined' as const })),
  sessions: [],
});

function detailOf(joinContacts: unknown, room = roomA): RoomDetail {
  return { room, messages: [], host: { node: 'hong', online: true }, outbox: [], ...(joinContacts === undefined ? {} : { joinContacts }) } as RoomDetail;
}

/** A fake server whose room `a` answers `detail`; POSTs run `onPost` first, which may change it or answer in its place. */
function serve(detail: RoomDetail, onPost: (url: string, body: string) => Response | void = () => undefined) {
  const details: Record<string, RoomDetail> = { a: detail };
  const server = fakeServer(details);
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? 'GET') !== 'GET') {
      const answer = onPost(String(input), String(init?.body ?? ''));
      if (answer) {
        server.requests.push(`${init?.method} ${String(input)}${init?.body ? ` ${String(init.body)}` : ''}`);
        return answer;
      }
    }
    return server.fetch(input, init);
  }) as typeof globalThis.fetch;
  restoreFetch = useFakeServer({ fetch });
  return { server, details };
}

const parkState = (overrides: Partial<MessengerState> = {}) => stateOf([summaryOf(roomA, { isHost: false })], { me: { name: 'park' }, contacts: [{ name: 'lee', state: 'connected' }], ...overrides });

const posts = (server: { requests: string[] }) => server.requests.filter((request) => !request.startsWith('GET '));

const refused = (code: string, status: number) => new Response(JSON.stringify({ ok: false, code }), { status, headers: { 'Content-Type': 'application/json' } });

/** A second room, older than `a` so that `a` opens first, whose participant choi is not my contact yet. */
const roomB = roomOf('b', 'Other', {
  people: ['hong', 'choi', 'park'].map((node) => ({ node, joinedAt: '2026-11-28T00:00:00Z', state: 'joined' as const })),
  sessions: [],
});
const twoRoomState = () => stateOf(
  [summaryOf(roomA, { isHost: false }), summaryOf(roomB, { isHost: false, lastAt: '2026-11-27T09:00:00Z' })],
  { me: { name: 'park' }, contacts: [{ name: 'lee', state: 'connected' }] },
);
const member = (node: string) => Array.from(document.querySelectorAll<HTMLElement>('.msgr-members-panel .msgr-member')).find((element) => element.querySelector('b')?.textContent === node);

// @req FR-MSG-018 AC-1 AC-10
test('FR-MSG-018 AC-1, AC-10: an invitation with participants asks before the join request; Add joins and adds, Leave room declines at once', async () => {
  const { server } = serve(detailOf(undefined));
  const invite = {
    id: 'i1', room: { id: 'a', name: 'Login API', hostNode: 'hong', people: ['hong', 'lee', 'kim'], sessions: [] }, invitedBy: 'lee', at: '2026-11-28T10:00:00Z',
    contactCandidates: ['hong', 'kim'],
  };
  await renderMessenger(parkState({ rooms: [], invites: [invite] as never }));
  await click(Array.from(document.querySelectorAll<HTMLButtonElement>('.msgr-toast button')).find((button) => button.textContent === 'Join'));
  await click(Array.from(document.querySelectorAll<HTMLInputElement>('input[name="msgr-join-mode"]'))[1]);
  await click(Array.from(document.querySelectorAll<HTMLButtonElement>('.msgr-dlg-f button')).find((button) => button.textContent === 'Join'));
  assert.ok(text().includes('This room has 2 participants who are not your contacts yet.'), 'the question comes before the join');
  assert.equal(posts(server).some((request) => request.includes('/invites/i1/accept')), false, 'no join request yet');
  await click(buttonNamed('Add to contacts'));
  const accept = posts(server).find((request) => request.includes('/invites/i1/accept'));
  assert.ok(accept?.includes('"contacts":"add"'), accept);

  await cleanupAll();
  server.requests.length = 0;
  await renderMessenger(parkState({ rooms: [], invites: [invite] as never }));
  await click(Array.from(document.querySelectorAll<HTMLButtonElement>('.msgr-toast button')).find((button) => button.textContent === 'Join'));
  await click(Array.from(document.querySelectorAll<HTMLInputElement>('input[name="msgr-join-mode"]'))[1]);
  await click(Array.from(document.querySelectorAll<HTMLButtonElement>('.msgr-dlg-f button')).find((button) => button.textContent === 'Join'));
  await click(buttonNamed('Leave room'));
  assert.deepEqual(posts(server).filter((request) => request.includes('/invites/')), ['POST /api/messenger/invites/i1/decline']);
  assert.equal(confirms, 0, 'no further confirmation');
});

// @req FR-MSG-018 AC-1
test('FR-MSG-018 AC-1: Join without contacts joins as before', async () => {
  const { server } = serve(detailOf(undefined));
  const invite = { id: 'i1', room: { id: 'a', name: 'Login API', hostNode: 'hong', people: ['hong'], sessions: [] }, invitedBy: 'lee', at: '2026-11-28T10:00:00Z', contactCandidates: ['hong'] };
  await renderMessenger(parkState({ rooms: [], invites: [invite] as never }));
  await click(Array.from(document.querySelectorAll<HTMLButtonElement>('.msgr-toast button')).find((button) => button.textContent === 'Join'));
  await click(Array.from(document.querySelectorAll<HTMLInputElement>('input[name="msgr-join-mode"]'))[1]);
  await click(Array.from(document.querySelectorAll<HTMLButtonElement>('.msgr-dlg-f button')).find((button) => button.textContent === 'Join'));
  await click(buttonNamed('Join without contacts'));
  assert.ok(posts(server).find((request) => request.includes('/invites/i1/accept'))?.includes('"contacts":"skip"'));
});

// @req FR-MSG-018 AC-1 AC-8 AC-10
test('FR-MSG-018 AC-1, AC-8, AC-10: after a join by code the open room asks; Add turns the same dialog into progress, and Leave room leaves at once', async () => {
  const { server, details } = serve(detailOf({ candidates: ['kim'], people: [] }), (url, body) => {
    if (url.endsWith('/rooms/a/join-contacts') && body.includes('"add"')) details.a = detailOf({ candidates: [], people: [person('kim', 'waiting')] });
  });
  await renderMessenger(parkState());
  await settle(30);
  assert.ok(text().includes('This room has 1 participant who is not your contact yet. Add them to your contacts?'));
  await click(buttonNamed('Add to contacts'));
  assert.ok(posts(server).includes('POST /api/messenger/rooms/a/join-contacts {"action":"add"}'));
  await settle(30);
  assert.ok(text().includes('Adding contacts'), 'the same dialog shows the progress');
  assert.ok(text().includes('Waiting for acceptance'));

  await cleanupAll();
  restoreFetch();
  const second = serve(detailOf({ candidates: ['kim'], people: [] }));
  await renderMessenger(parkState());
  await settle(30);
  await click(buttonNamed('Leave room'));
  assert.ok(posts(second.server).includes('POST /api/messenger/rooms/a/leave'));
  assert.equal(confirms, 0, 'Leave room in this dialog asks nothing more');
});

// @req FR-MSG-018 AC-8
test('FR-MSG-018 AC-8: the room notice tells how many are still not contacts, closes for good, and is gone at zero', async () => {
  const withJung = { ...roomA, people: [...roomA.people, { node: 'jung', joinedAt: '2026-11-28T00:00:00Z', state: 'joined' as const }] };
  const { server } = serve({ ...detailOf({ candidates: [], people: [person('hong', 'done'), person('kim', 'failed', 'UNREACHABLE'), person('jung', 'offline')] }), room: withJung });
  await renderMessenger(parkState({ contacts: [{ name: 'lee', state: 'connected' }, { name: 'hong', state: 'connected' }] }));
  await settle(30);
  const notice = document.querySelector('.msgr-jc-notice');
  assert.ok(notice?.textContent?.includes('2 participants are not your contacts yet. Talking in this room works as before.'));
  assert.ok(notice?.classList.contains('msgr-banner-info'), 'information, not a warning');
  await click(notice!.querySelector<HTMLButtonElement>('.msgr-banner-x') ?? undefined);
  assert.ok(posts(server).includes('POST /api/messenger/rooms/a/join-contacts/notice/dismiss'));
  assertAbsent(document.querySelector('.msgr-jc-notice'), 'the notice closes for good');

  await cleanupAll();
  restoreFetch();
  serve(detailOf({ candidates: [], people: [person('hong', 'done'), person('kim', 'done')] }));
  await renderMessenger(parkState({ contacts: [{ name: 'hong', state: 'connected' }, { name: 'kim', state: 'connected' }] }));
  await settle(30);
  assertAbsent(document.querySelector('.msgr-jc-notice'), 'nobody left: no notice');
});

// @req FR-MSG-018 AC-8
test('FR-MSG-018 AC-8: the room notice leaves out listed people who have left the room', async () => {
  const twoLeft = { ...roomA, people: roomA.people.filter((member) => member.node === 'hong' || member.node === 'park') };
  serve({ ...detailOf({ candidates: [], people: [person('hong', 'done'), person('kim', 'failed', 'UNREACHABLE')] }), room: twoLeft });
  await renderMessenger(parkState({ contacts: [{ name: 'hong', state: 'connected' }] }));
  await settle(30);
  assertAbsent(document.querySelector('.msgr-jc-notice'), 'every participant still in the room is a contact');
});

// @req FR-MSG-018 AC-7 AC-8
test('FR-MSG-018 AC-7, AC-8: the members panel puts the reason under a not-contact person and turns Add into Retry for a failure', async () => {
  const withJung = { ...roomA, people: [...roomA.people, { node: 'jung', joinedAt: '2026-11-28T00:00:00Z', state: 'joined' as const }] };
  const served = serve({ ...detailOf({ candidates: [], people: [person('kim', 'failed', 'LAN_ADDRESS_DENIED'), person('jung', 'offline')], noticeClosed: true }), room: withJung });
  await renderMessenger(parkState());
  await settle(30);
  await click(document.querySelector<HTMLButtonElement>('.msgr-members') ?? undefined);
  await settle(30);
  const member = (node: string) => Array.from(document.querySelectorAll<HTMLElement>('.msgr-members-panel .msgr-member')).find((element) => element.querySelector('b')?.textContent === node)!;
  assert.ok(member('kim').textContent?.includes("This PC's address is not in the allow list of kim's PC."));
  assert.ok(member('jung').textContent?.includes('It continues when the PC is on. Nothing to do.'));
  assert.equal(Array.from(member('jung').querySelectorAll('button')).some((button) => button.textContent === 'Retry' || button.textContent?.startsWith('Add ')), false, 'PC off waits by itself');
  assert.equal(Array.from(member('kim').querySelectorAll('button')).some((button) => button.textContent?.startsWith('Add ')), false, 'tried once: Retry instead of Add');
  await click(Array.from(member('kim').querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Retry'));
  assert.ok(posts(served.server).includes('POST /api/messenger/rooms/a/join-contacts/kim/retry'));
  assert.ok(Array.from(member('hong').querySelectorAll('button')).some((button) => button.textContent === 'Add hong to contacts'), 'someone never tried keeps Add');
});

// @req FR-MSG-018 AC-7
test('FR-MSG-018 AC-7: in the messenger a refused Retry in the progress dialog shows next to that person', async () => {
  const { server, details } = serve(detailOf({ candidates: ['kim'], people: [] }), (url, body) => {
    if (url.endsWith('/rooms/a/join-contacts') && body.includes('"add"')) details.a = detailOf({ candidates: [], people: [person('kim', 'failed', 'UNREACHABLE')] });
    if (url.endsWith('/join-contacts/kim/retry')) return refused('ROOM_NOT_FOUND', 404);
  });
  await renderMessenger(parkState());
  await settle(30);
  await click(buttonNamed('Add to contacts'));
  await settle(30);
  await click(jcRow('kim')?.querySelector<HTMLButtonElement>('button') ?? undefined);
  await settle(30);
  assert.ok(posts(server).includes('POST /api/messenger/rooms/a/join-contacts/kim/retry'));
  assert.equal(jcRow('kim')?.querySelector('[role="alert"]')?.textContent ?? null, 'The room no longer exists.', 'the refused Retry is on screen');
});

// @req FR-MSG-018 AC-7
test('FR-MSG-018 AC-7: in the members panel a refused Retry shows under that person', async () => {
  const { server } = serve({ ...detailOf({ candidates: [], people: [person('kim', 'failed', 'UNREACHABLE')], noticeClosed: true }) }, (url) => {
    if (url.endsWith('/join-contacts/kim/retry')) return refused('ROOM_NOT_FOUND', 404);
  });
  await renderMessenger(parkState());
  await settle(30);
  await click(document.querySelector<HTMLButtonElement>('.msgr-members') ?? undefined);
  await settle(30);
  await click(Array.from(member('kim')?.querySelectorAll<HTMLButtonElement>('button') ?? []).find((button) => button.textContent === 'Retry'));
  await settle(30);
  assert.ok(posts(server).includes('POST /api/messenger/rooms/a/join-contacts/kim/retry'));
  assert.equal(member('kim')?.querySelector('[role="alert"]')?.textContent ?? null, 'The room no longer exists.', 'the refused Retry is on screen');
});

// @req FR-MSG-018 AC-1 AC-7
test('FR-MSG-018 AC-1, AC-7: a Retry refused in one room does not show in the next room\'s join contacts dialog', async () => {
  const { details } = serve({ ...detailOf({ candidates: [], people: [person('kim', 'failed', 'UNREACHABLE')], noticeClosed: true }) }, (url) => {
    if (url.endsWith('/join-contacts/kim/retry')) return refused('ROOM_NOT_FOUND', 404);
  });
  details.b = detailOf({ candidates: ['choi'], people: [] }, roomB);
  await renderMessenger(twoRoomState());
  await settle(30);
  await click(document.querySelector<HTMLButtonElement>('.msgr-members') ?? undefined);
  await settle(30);
  await click(Array.from(member('kim')?.querySelectorAll<HTMLButtonElement>('button') ?? []).find((button) => button.textContent === 'Retry'));
  await settle(30);
  await click(roomRow('Other'));
  await settle(30);
  assert.ok(text().includes('This room has 1 participant who is not your contact yet.'), 'room b asks');
  const leaked = document.querySelector('.msgr-jc [role="alert"]');
  assert.equal(leaked === null, true, `room b's dialog starts without room a's error (found: ${JSON.stringify(leaked?.textContent ?? '')})`);
});

// @req FR-MSG-018 AC-1
test('FR-MSG-018 AC-1: an answer refused in one room\'s join contacts dialog does not show in the next room\'s', async () => {
  const { details } = serve(detailOf({ candidates: ['kim'], people: [] }), (url) => {
    if (url.endsWith('/rooms/a/join-contacts')) return refused('INTERNAL', 500);
  });
  details.b = detailOf({ candidates: ['choi'], people: [] }, roomB);
  await renderMessenger(twoRoomState());
  await settle(30);
  await click(buttonNamed('Add to contacts'));
  await settle(30);
  assert.equal(document.querySelector('.msgr-jc [role="alert"]') !== null, true, 'room a shows its refusal');
  await click(roomRow('Other'));
  await settle(30);
  assert.ok(text().includes('Other participants'), 'room b asks');
  const leaked = document.querySelector('.msgr-jc [role="alert"]');
  assert.equal(leaked === null, true, `room b's dialog starts without room a's error (found: ${JSON.stringify(leaked?.textContent ?? '')})`);
  assert.equal(buttonNamed('Add to contacts')?.disabled, false, 'and is not busy');
});

// @req FR-MSG-018 AC-2 AC-3
test('FR-MSG-018 AC-2, AC-3: an existing participant sees a non-blocking acceptance card in the room with the same scope sentence', async () => {
  const { server } = serve(detailOf(undefined));
  await renderMessenger(stateOf([summaryOf(roomA)], {
    me: { name: 'kim' }, contacts: [{ name: 'hong', state: 'connected' }],
    joinCards: [{ newcomer: 'park', roomId: 'a', roomName: 'Login API', at: '2026-11-28T10:05:00Z' }],
  } as never));
  await settle(30);
  const card = document.querySelector('.msgr-jc-card');
  assert.ok(card?.textContent?.includes('park wants to be your contact'));
  assert.ok(card?.textContent?.includes(SCOPE));
  assertAbsent(document.querySelector('.window-dialog-layer-modal'), 'not a blocking window');
  assert.ok(document.querySelector('.msgr-chat textarea'), 'the conversation goes on');
  await click(Array.from(card!.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Accept'));
  assert.ok(posts(server).includes('POST /api/messenger/join-cards/park/accept'));
  await click(Array.from(card!.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Decline'));
  assert.ok(posts(server).includes('POST /api/messenger/join-cards/park/decline'));
});

// @req FR-MSG-018 AC-15
test('FR-MSG-018 AC-15: an acceptance card raises the messenger button badge', async () => {
  await render(React.createElement(MessengerButton, {
    state: stateOf([], { joinCards: [{ newcomer: 'park', roomId: 'a', roomName: 'Login API', at: '' }] } as never), active: false, onClick: () => undefined,
  }));
  assert.equal(document.querySelector('.header-messenger-badge')?.textContent, '1');
});

// @req FR-MSG-018 AC-9
test('FR-MSG-018 AC-9: in the messenger on a 390px-wide screen the dialog opens as a bottom sheet', async () => {
  const previous = Object.getOwnPropertyDescriptor(view(), 'innerWidth');
  Object.defineProperty(view(), 'innerWidth', { configurable: true, value: 390 });
  try {
    serve(detailOf({ candidates: ['kim'], people: [] }));
    await renderMessenger(parkState());
    await settle(30);
    assert.ok(document.querySelector('.msgr-jc-sheet'), 'the viewport width reaches the dialog');
  } finally {
    if (previous) Object.defineProperty(view(), 'innerWidth', previous);
  }
});

// @req FR-MSG-018 AC-17
test('FR-MSG-018 AC-17: the dialog speaks Korean from the ko catalog', async () => {
  const { readFileSync } = await import('node:fs');
  const { installCatalog } = await import('../../src/i18n/i18n.ts');
  const load = (lang: string) => JSON.parse(readFileSync(new URL(`../../public/locales/messages.${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>;
  installCatalog('ko', load('ko'));
  try {
    const { props } = dialogProps({ people: ['hong', 'kim'] });
    await render(React.createElement(JoinContactsDialog, props));
    await settle(30);
    assert.ok(text().includes('이 방에 아직 연락처가 아닌 참여자가 2명 있습니다. 연락처에 추가할까요?'));
    assert.ok(buttonNamed('연락처에 추가'));
    assert.ok(buttonNamed('방 나가기'));
    assert.ok(buttonNamed('연락처 없이 참여'));
  } finally {
    installCatalog('en', load('en'));
  }
});
