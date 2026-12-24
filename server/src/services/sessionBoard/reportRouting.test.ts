// FR-SBOARD-006, FR-SBOARD-008, OBS-SBOARD-001: which messages become reports, what is typed for them and when.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { InputOutcome } from '../McpGatewayDeliveryResult.js';
import type { AgentMessage } from './agentDesk.js';
import { withTestDesk, type TestDesk } from './testDesk.js';

const TAG = '[from: name-W · sessionKey W]';

const message = (over: Partial<AgentMessage> = {}): AgentMessage => {
  const prompt = over.prompt ?? 'hello';
  return { sender: 'W', recipient: 'LEAD', prompt, tag: TAG, raw: `${TAG} ${prompt}`, submit: true, ...over };
};

/** Takes a message and types it the way McpToolService does. */
function send({ agents, typed }: TestDesk, over: Partial<AgentMessage> = {}, outcome: InputOutcome = 'typed'): string {
  const taken = agents.takeMessage(message(over));
  if (!taken) return 'none';
  if (taken.text === null) return `${taken.id} held`;
  if (outcome === 'typed') typed.push({ to: over.recipient ?? 'LEAD', text: taken.text, submit: true });
  return `${taken.id} ${taken.settle(outcome)}`;
}

test('FR-SBOARD-006 AC-1 a message to a role holder, the supervisor or the leader is stored before it is typed', async () => {
  await withTestDesk((bench) => {
    const { agents, desk, tabs, roles, reports } = bench;
    roles.lead = 'LEAD';
    const taken = agents.takeMessage(message({ prompt: 'one\ntwo' }));
    const [stored] = reports();
    assert.equal(taken?.id, 'R-1');
    assert.equal([stored.sender_session_key, stored.sender_alias, stored.recipient_session_key, stored.kind, stored.state, stored.summary, stored.body, stored.body_chars, stored.read_at].join('|'),
      'W|name-W|LEAD|message||one two|one\ntwo|7|');
    assert.equal(send(bench, { recipient: 'V' }), 'none');
    desk.write('W', { source: 'supervisor', sessionKey: 'V' }, { goal: 'g', supervisor: 'V' });
    assert.equal(send(bench, { recipient: 'V' }), 'R-2 raw');
    tabs.find((tab) => tab.sessionKey === 'W')!.leaderSessionKey = 'X';
    assert.equal(send(bench, { recipient: 'X' }), 'R-3 raw');
    assert.equal(send(bench, { recipient: 'C1', leader: 'C1' }), 'R-4 raw');
  });
});

test('FR-SBOARD-006 AC-1 the summary is the first 120 code points on one line', async () => {
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    send(bench, { prompt: '\r\n' + '😀'.repeat(130) });
    assert.equal(bench.reports()[0].summary, ' ' + '😀'.repeat(119));
  });
});

test('FR-SBOARD-006 AC-2 a prompt of 800 code points is typed raw and its report is read once it is typed', async () => {
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    const prompt = '😀'.repeat(800);
    const taken = bench.agents.takeMessage(message({ prompt }))!;
    assert.equal(taken.text, `${TAG} ${prompt}`);
    assert.equal(bench.reports()[0].read_at, null);
    assert.equal(taken.settle('typed'), 'raw');
    assert.equal(`${bench.reports()[0].delivery} ${bench.reports()[0].read_at}`, `raw ${bench.clock.at}`);
  });
});

test('FR-SBOARD-006 AC-2 a message the gateway keeps for the main conversation is not read yet', async () => {
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    assert.equal(send(bench, {}, 'held'), 'R-1 held');
    assert.equal(bench.reports()[0].read_at, null);
  });
});

test('FR-SBOARD-006 AC-3 a prompt of 801 code points is typed as one line that says how to read it', async () => {
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    const prompt = 'line one\r\nline two ' + 'x'.repeat(800);
    assert.equal(send(bench, { prompt }), 'R-1 notice');
    const shown = 'line one line two ' + 'x'.repeat(62);
    assert.equal(bench.typed[0].text, `${TAG} report R-1 · message · "${shown}…" — read it with buildergate.session.inbox {"action":"read","id":"R-1"}`);
    assert.equal(bench.reports()[0].read_at, null);
    assert.equal(send(bench, { prompt, tag: undefined, raw: prompt }), 'R-2 notice');
    assert.equal(bench.typed[1].text.startsWith('report R-2 · message · "'), true);
  });
});

test('FR-SBOARD-006 AC-4 the role is stored when it was addressed or reached as the fallback supervisor', async () => {
  await withTestDesk((bench) => {
    const { roles, desk, reports } = bench;
    roles.lead = 'LEAD';
    roles.coordinators = ['C1', 'X'];
    send(bench, { recipient: 'LEAD', role: 'lead' });
    send(bench, { recipient: 'X', role: 'coordinator' });
    send(bench, { recipient: 'C1' });
    send(bench, { recipient: 'LEAD' });
    desk.write('W', { source: 'supervisor', sessionKey: 'C1' }, { goal: 'g', supervisor: 'C1' });
    send(bench, { recipient: 'C1' });
    assert.equal(reports().map((row) => `${row.recipient_session_key}:${row.recipient_role ?? '-'}:${row.recipient_workspace_id ?? '-'}`).join(' '),
      'LEAD:lead:- X:coordinator:w2 C1:coordinator:w1 LEAD:-:- C1:-:-');
  });
});

test('FR-SBOARD-006 AC-6 when the report cannot be stored the message is left to the way of today', async (t) => {
  t.mock.method(console, 'warn', () => {});
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    bench.db.exec('DROP TABLE session_reports');
    assert.equal(send(bench), 'none');
  });
});

test('FR-SBOARD-006 AC-7 a message to a session that is nothing to the sender, or from no session here, is no report', async () => {
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    assert.equal(send(bench, { recipient: 'V' }), 'none');
    assert.equal(send(bench, { sender: 'elsewhere' }), 'none');
    assert.equal(bench.reports().length, 0);
  });
});

test('FR-SBOARD-006 AC-2 a paste with a line break, which the terminal refuses today, is not taken', async () => {
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    assert.equal(send(bench, { prompt: 'a\nb', submit: false }), 'none');
    assert.equal(bench.reports().length, 0);
    assert.equal(send(bench, { prompt: 'a\n' + 'b'.repeat(800), submit: false }), 'R-1 notice');
  });
});

test('FR-SBOARD-005 AC-2 a lead that only received reports keeps them after a restore', async () => {
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    send(bench);
    bench.tabs[0] = { id: 't-new', sessionKey: 'NEW', workspaceId: 'w1' };
    bench.desk.inheritTab('t-LEAD', 't-new');
    assert.equal(bench.reports()[0].recipient_session_key, 'NEW');
  });
});

test('FR-SBOARD-008 AC-1 while the recipient is held nothing is typed and the report says held', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.busy.add('LEAD');
    assert.equal(send(bench), 'R-1 held');
    await bench.tick(2_000);
    assert.equal(bench.typed.length, 0);
    assert.equal(`${bench.reports()[0].delivery} ${bench.reports()[0].read_at}`, 'held null');
  });
});

test('FR-SBOARD-008 AC-2 a blocked report is typed at once, also while others wait', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.busy.add('LEAD');
    send(bench);
    const answer = await bench.agents.setProgress('W', TAG, { state: 'blocked', summary: 'no key' });
    assert.equal(answer.ok && answer.report.delivery, 'raw');
    assert.equal(bench.typed.map((input) => `${input.to} ${input.submit} ${input.text}`).join(), `LEAD true ${TAG} progress blocked: no key`);
    const other = await bench.agents.setProgress('W', TAG, { state: 'done', summary: 'ok' });
    assert.equal(other.ok && other.report.delivery, 'held');
    assert.equal(bench.typed.length, 1);
  });
});

test('FR-SBOARD-008 AC-1 AC-2 a blocked report waits where a typed line would answer a prompt or reach a shell', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.prompting.add('LEAD');
    const answer = await bench.agents.setProgress('W', TAG, { state: 'blocked', summary: 'no key' });
    assert.equal(`${answer.ok && answer.report.delivery} ${bench.typed.length}`, 'held 0');
    bench.prompting.clear();
    await bench.tick(2_000);
    assert.equal(bench.typed.length, 1);
  });
});

test('FR-SBOARD-008 AC-3 one waiting item is typed in its own form at the next check', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.busy.add('LEAD');
    send(bench, { submit: false });
    bench.busy.clear();
    await bench.tick(2_000);
    assert.equal(JSON.stringify(bench.typed), JSON.stringify([{ to: 'LEAD', text: `${TAG} hello`, submit: false }]));
    assert.equal(`${bench.reports()[0].delivery} ${bench.reports()[0].read_at !== null}`, 'raw true');
    bench.busy.add('LEAD');
    send(bench, { prompt: 'x'.repeat(801) });
    bench.busy.clear();
    await bench.tick(2_000);
    assert.equal(bench.typed[1].text.startsWith(`${TAG} report R-2 · message · "xxx`), true);
    assert.equal(`${bench.reports()[1].delivery} ${bench.reports()[1].read_at}`, 'notice null');
    await bench.tick(2_000);
    assert.equal(bench.typed.length, 2);
  });
});

test('FR-SBOARD-008 AC-4 several waiting items are typed as one line with their counts and ids', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.busy.add('LEAD');
    for (const state of ['done', 'in_progress', 'done'] as const) await bench.agents.setProgress('W', TAG, { state, summary: 's' });
    for (let i = 0; i < 9; i += 1) send(bench);
    bench.busy.clear();
    await bench.tick(2_000);
    assert.equal(bench.typed.length, 1);
    assert.equal(bench.typed[0].text, '[BuilderGate inbox] reports 12: 2 done, 1 in_progress, 9 messages — '
      + 'R-1, R-2, R-3, R-4, R-5, R-6, R-7, R-8, R-9, R-10, +2 more — read with buildergate.session.inbox {"action":"list","status":"unread"}');
    assert.equal(bench.reports().every((row) => row.delivery === 'batched' && row.read_at === null), true);
  });
});

test('FR-SBOARD-008 AC-5 items a terminal refuses stay queued, also a message that was to be typed at once', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    assert.equal(send(bench, {}, 'refused'), 'R-1 held');
    bench.terminal.answer = 'refused';
    await bench.tick(2_000);
    assert.equal(bench.reports()[0].delivery, 'held');
    bench.terminal.answer = 'typed';
    await bench.tick(2_000);
    assert.equal(bench.typed.map((input) => input.text).join(), `${TAG} hello`);
  });
});

test('FR-SBOARD-008 AC-8 a report whose text is typed but whose Enter is refused is not typed again, and stays unread in the inbox', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    const flush = async () => { bench.terminal.answer = 'typed'; await bench.tick(2_000); };
    assert.equal(send(bench, {}, 'unentered'), 'R-1 held', 'a message typed at once');
    await flush();
    assert.equal(bench.typed.length, 0);
    bench.busy.add('LEAD');
    send(bench);
    bench.busy.clear();
    bench.terminal.answer = 'unentered';
    await bench.tick(2_000);
    await flush();
    assert.equal(bench.typed.length, 1, 'a waiting report');
    send(bench, {}, 'held');
    bench.agents.heldLines.done('LEAD', `${TAG} hello`, 'unentered');
    await flush();
    assert.equal(bench.typed.length, 1, 'a line the gateway kept back');
    bench.terminal.answer = 'unentered';
    await bench.agents.setProgress('W', TAG, { state: 'done', summary: 's' });
    await flush();
    assert.equal(bench.typed.length, 2, 'a progress report');
    assert.equal(bench.reports().map((row) => `${row.delivery} ${row.read_at}`).join(), Array(4).fill('held null').join());
  });
});

test('FR-SBOARD-008 AC-5 a closed tab drops its queue and the report stays unread', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.busy.add('LEAD');
    send(bench);
    const [tab] = bench.tabs.splice(0, 1);
    bench.desk.tabsRemoved(['LEAD']);
    bench.tabs.push(tab);
    bench.busy.clear();
    await bench.tick(2_000);
    assert.equal(bench.typed.length, 0);
    assert.equal(`${bench.reports()[0].delivery} ${bench.reports()[0].read_at}`, 'held null');
  });
});

test('OBS-SBOARD-001 AC-1 each typed input adds to the row of its hour, recipient, sender and kind', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    const { typed, db } = bench;
    send(bench, { prompt: '😀😀' });
    send(bench, { prompt: 'abc' });
    send(bench, { prompt: 'x'.repeat(900) });
    bench.busy.add('LEAD');
    send(bench, { prompt: 'four' });
    send(bench, { prompt: 'fives' });
    bench.busy.clear();
    await bench.tick(2_000);
    const chars = typed.map((input) => [...input.text].length);
    const rows = db.prepare('SELECT * FROM lead_input_hourly ORDER BY rowid').all() as Array<Record<string, unknown>>;
    assert.equal(rows.map((row) => Object.values(row).join('|')).join('\n'), [
      `2026-12-22T08:00:00.000Z|LEAD|W|raw|2|${chars[0] + chars[1]}|5`,
      `2026-12-22T08:00:00.000Z|LEAD|W|notice|1|${chars[2]}|900`,
      `2026-12-22T08:00:00.000Z|LEAD|*|batched|1|${chars[3]}|9`,
    ].join('\n'));
  });
});

test('OBS-SBOARD-001 AC-2 the rows of the asked hours come with aliases and totals per kind', async () => {
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    send(bench);
    bench.clock.at = '2026-12-22T10:00:00.000Z';
    send(bench);
    const all = bench.agents.leadInput(3);
    assert.equal(all.rows.map((row) => `${row.hour} ${row.recipientAlias} ${row.senderAlias} ${row.kind} ${row.count}`).join(),
      '2026-12-22T08:00:00.000Z name-LEAD name-W raw 1,2026-12-22T10:00:00.000Z name-LEAD name-W raw 1');
    assert.equal(`${all.totals.raw.count} ${all.totals.raw.sourceChars} ${all.totals.notice.count} ${all.totals.batched.typedChars}`, '2 10 0 0');
    assert.equal(bench.agents.leadInput(2).rows.length, 1);
  });
});

test('OBS-SBOARD-001 AC-3 AC-4 a new hour logs the hour before once per recipient, and no text is kept or logged', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    bench.roles.coordinators = ['C1'];
    send(bench, { prompt: 'private words' });
    send(bench, { prompt: 'private words ' + 'x'.repeat(900) });
    send(bench, { recipient: 'C1', prompt: 'private words' });
    assert.equal(log.mock.callCount(), 0);
    const chars = bench.typed.map((input) => [...input.text].length);
    bench.clock.at = '2026-12-22T09:00:00.000Z';
    send(bench);
    send(bench);
    const lines = log.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(lines.join('\n'), [
      `[SessionBoard] lead-input hour=2026-12-22T08:00:00.000Z recipient=name-C1 raw=1/${chars[2]} notice=0/0 batched=0/0 source=13`,
      `[SessionBoard] lead-input hour=2026-12-22T08:00:00.000Z recipient=name-LEAD raw=1/${chars[0]} notice=1/${chars[1]} batched=0/0 source=927`,
    ].join('\n'));
    assert.equal(JSON.stringify(bench.db.prepare('SELECT * FROM lead_input_hourly').all()).includes('private'), false);
  });
});

test('FR-SBOARD-008 AC-6 a waiting report that was read through the inbox is not typed any more', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.busy.add('LEAD');
    for (let i = 0; i < 4; i += 1) send(bench, { prompt: `message ${i + 1}` });
    bench.agents.readReport('LEAD', 1);
    bench.agents.markReports('LEAD', [2], 'handled', null);
    bench.busy.clear();
    await bench.tick(2_000);
    assert.equal(bench.typed.map((input) => input.text).join(),
      '[BuilderGate inbox] reports 2: 2 messages — R-3, R-4 — read with buildergate.session.inbox {"action":"list","status":"unread"}');
    assert.equal(bench.reports().map((row) => row.delivery).join(), 'held,held,batched,batched');
  });
});

test('FR-SBOARD-008 AC-6 with one report left it is typed in its own form, with none nothing is', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.busy.add('LEAD');
    send(bench);
    send(bench, { prompt: 'second' });
    bench.agents.readReport('LEAD', 1);
    bench.busy.clear();
    await bench.tick(2_000);
    assert.equal(bench.typed.map((input) => input.text).join(), `${TAG} second`);
    bench.busy.add('LEAD');
    send(bench);
    bench.agents.markReports('LEAD', [3], 'handled', null);
    bench.busy.clear();
    await bench.tick(2_000);
    assert.equal(bench.typed.length, 1);
    assert.equal(send(bench), 'R-4 raw', 'nothing waits any more');
  });
});

const countedInputs = ({ db }: TestDesk) => (db.prepare('SELECT kind, count, source_chars FROM lead_input_hourly ORDER BY rowid').all() as Array<Record<string, unknown>>)
  .map((row) => Object.values(row).join(':')).join();

test('FR-SBOARD-006 AC-8 a message the gateway typed later is then raw, read and counted', async () => {
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    send(bench, {}, 'held');
    assert.equal(countedInputs(bench), '');
    const line = `${TAG} hello`;
    assert.equal(bench.agents.heldLines.textNow('LEAD', line), line);
    bench.agents.heldLines.done('LEAD', line, 'typed');
    assert.equal(`${bench.reports()[0].delivery} ${bench.reports()[0].read_at}`, `raw ${bench.clock.at}`);
    assert.equal(countedInputs(bench), 'raw:1:5');
    assert.equal(bench.agents.heldLines.textNow('LEAD', 'no report'), 'no report', 'other lines are typed as they are');
  });
});

test('FR-SBOARD-006 AC-8 a waiting line the gateway keeps back is settled when it is typed, and waits again when it is refused', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.busy.add('LEAD');
    send(bench);
    send(bench);
    bench.busy.clear();
    bench.terminal.answer = 'held';
    await bench.tick(2_000);
    const line = '[BuilderGate inbox] reports 2: 2 messages — R-1, R-2 — read with buildergate.session.inbox {"action":"list","status":"unread"}';
    assert.equal(bench.agents.heldLines.textNow('LEAD', line), line);
    bench.agents.heldLines.done('LEAD', line, 'refused');
    assert.equal(bench.reports().map((row) => row.delivery).join(), 'held,held');
    await bench.tick(2_000);
    bench.agents.heldLines.done('LEAD', line, 'typed');
    assert.equal(bench.reports().map((row) => row.delivery).join(), 'batched,batched');
    assert.equal(countedInputs(bench), 'batched:1:10');
  });
});

test('FR-SBOARD-008 AC-6 a line the gateway keeps back names only the reports still unread, and is dropped with none', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    send(bench, {}, 'held');
    bench.agents.readReport('LEAD', 1);
    assert.equal(bench.agents.heldLines.textNow('LEAD', `${TAG} hello`), null);
    bench.busy.add('LEAD');
    send(bench);
    send(bench, { prompt: 'second' });
    bench.busy.clear();
    bench.terminal.answer = 'held';
    await bench.tick(2_000);
    bench.agents.readReport('LEAD', 2);
    const line = '[BuilderGate inbox] reports 2: 2 messages — R-2, R-3 — read with buildergate.session.inbox {"action":"list","status":"unread"}';
    assert.equal(bench.agents.heldLines.textNow('LEAD', line), `${TAG} second`);
    bench.agents.heldLines.done('LEAD', line, 'typed');
    assert.equal(bench.reports().map((row) => row.delivery).join(), 'held,held,raw');
  });
});

const LONG = 'long '.repeat(200).trim();

test('FR-SBOARD-024 AC-6 turned off, every waiting report is typed whole and once, however busy its reader is', async () => {
  await withTestDesk(async (bench) => {
    const { desk, agents, roles, busy, typed, reports } = bench;
    roles.lead = 'LEAD';
    busy.add('LEAD');
    assert.equal(send(bench), 'R-1 held');
    assert.equal(send(bench, { prompt: LONG }), 'R-2 held');
    await agents.setProgress('V', '[from: V]', { state: 'done', summary: 'built', detail: LONG });
    assert.equal(send(bench, { prompt: 'was read' }), 'R-4 held');
    agents.readReport('LEAD', 4);
    await desk.handOutReports();
    assert.equal(typed.map(({ to, text }) => `${to} ${text}`).join('|'), [`LEAD ${TAG} hello`, `LEAD ${TAG} ${LONG}`, `LEAD [from: V] progress done: built\n\n${LONG}`].join('|'));
    assert.equal(reports().every((row) => row.read_at !== null), true);
    await desk.handOutReports();
    assert.equal(typed.length, 3);
  });
});

test('FR-SBOARD-024 AC-6 a waiting report the terminal refuses when turned off stays unread and is not tried again', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.busy.add('LEAD');
    send(bench);
    bench.terminal.answer = 'refused';
    await bench.desk.handOutReports();
    assert.equal(bench.asked.join(), `${TAG} hello`);
    bench.terminal.answer = 'typed';
    bench.busy.clear();
    await bench.tick(2_000);
    assert.equal(`${bench.asked.length} ${bench.reports()[0].read_at}`, '1 null');
  });
});

test('FR-SBOARD-024 AC-6 FR-MSG-004 AC-1 turned off, a waiting report is not typed into the shell an ended agent left: it stays unread, and the log says so', async (t) => {
  const warned = t.mock.method(console, 'warn', () => {});
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.busy.add('LEAD');
    send(bench);
    bench.presence.set('LEAD', 'none');
    await bench.desk.handOutReports();
    assert.equal(bench.asked.length, 0);
    assert.equal(bench.reports()[0].read_at, null);
    assert.match(String(warned.mock.calls[0].arguments[0]), /no agent.*unread.*R-1/);
  });
});

test('FR-SBOARD-024 AC-6 turned off while the agent is being looked for, the report is typed once it is seen', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    bench.busy.add('LEAD');
    send(bench);
    bench.presence.set('LEAD', 'awaited');
    const turnedOff = bench.desk.handOutReports();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(bench.asked.length, 0);
    bench.presence.set('LEAD', 'here');
    await turnedOff;
    assert.equal(bench.asked.join(), `${TAG} hello`);
  });
});

for (const [name, prompts, whole] of [
  ['a short report', ['one'], []],
  ['a line that names the inbox', ['one', LONG], [`${TAG} one`, `${TAG} ${LONG}`]],
] as const) {
  test(`FR-SBOARD-024 AC-6 turned off while ${name} is being typed, each whole text is typed once`, async () => {
    await withTestDesk(async (bench) => {
      bench.roles.lead = 'LEAD';
      bench.busy.add('LEAD');
      for (const prompt of prompts) send(bench, { prompt });
      bench.busy.clear();
      let resume = () => {};
      bench.terminal.paused = new Promise((resolve) => { resume = resolve; });
      await bench.tick(2_000);
      send(bench, { prompt: 'three' });
      const turnedOff = bench.desk.handOutReports();
      resume();
      await turnedOff;
      assert.equal(bench.asked.slice(1).join('|'), [...whole, `${TAG} three`].join('|'));
      assert.equal(bench.reports().every((row) => row.read_at !== null), true);
    });
  });
}

/** A long message that was taken before the board is turned off and ends as `outcome` after it. */
async function lateMessage(bench: TestDesk, outcome: InputOutcome) {
  bench.roles.lead = 'LEAD';
  const taken = bench.agents.takeMessage(message({ prompt: LONG }))!;
  const turnedOff = bench.desk.handOutReports();
  taken.settle(outcome);
  await turnedOff;
  return taken.text!;
}

test('FR-SBOARD-024 AC-6 a message refused just after the board is turned off is typed whole', async () => {
  await withTestDesk(async (bench) => {
    await lateMessage(bench, 'refused');
    assert.equal(bench.asked.join('|'), `${TAG} ${LONG}`);
  });
});

test('FR-SBOARD-024 AC-6 a notice typed just after the board is turned off names a tool that is gone, so the whole text follows it', async () => {
  await withTestDesk(async (bench) => {
    await lateMessage(bench, 'typed');
    assert.equal(bench.asked.join('|'), `${TAG} ${LONG}`);
  });
});

test('FR-SBOARD-024 AC-6 a message the gateway keeps back just after the board is turned off is typed whole later', async () => {
  await withTestDesk(async (bench) => {
    const line = await lateMessage(bench, 'held');
    assert.equal(bench.gatewayLines.textNow('LEAD', line), `${TAG} ${LONG}`);
  });
});

/** Closes the desk the way turning the board off does: what the gateway types later can ask the file nothing. */
async function turnOff({ desk, db }: TestDesk) {
  await desk.handOutReports();
  desk.stop();
  db.exec('DROP TABLE session_reports');
}

test('FR-SBOARD-024 AC-6 a notice the gateway kept back is typed as the whole report once the desk is closed', async () => {
  await withTestDesk(async (bench) => {
    const { agents, roles, gatewayLines } = bench;
    roles.lead = 'LEAD';
    const taken = agents.takeMessage(message({ prompt: LONG }))!;
    taken.settle('held');
    await turnOff(bench);
    assert.equal(gatewayLines.textNow('LEAD', taken.text!), `${TAG} ${LONG}`);
    gatewayLines.done('LEAD', taken.text!, 'typed');
    assert.equal(gatewayLines.textNow('LEAD', taken.text!), taken.text, 'forgotten once it is typed');
  });
});

test('FR-SBOARD-024 AC-6 a notice the gateway kept back whose report was read before the board was turned off is not typed', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    const taken = bench.agents.takeMessage(message({ prompt: LONG }))!;
    taken.settle('held');
    bench.agents.readReport('LEAD', 1);
    await turnOff(bench);
    assert.equal(bench.gatewayLines.textNow('LEAD', taken.text!), null);
  });
});

test('FR-SBOARD-024 AC-6 a line for several reports the gateway kept back is typed as their whole texts, also by a board that is on again', async () => {
  await withTestDesk(async (bench) => {
    const { agents, roles, gatewayLines, terminal, busy } = bench;
    roles.lead = 'LEAD';
    busy.add('LEAD');
    send(bench, { prompt: 'one' });
    send(bench, { prompt: LONG });
    busy.clear();
    terminal.answer = 'held';
    await bench.tick(2_000);
    const [batch] = bench.asked;
    const whole = `${TAG} one\n\n${TAG} ${LONG}`;
    await turnOff(bench);
    assert.equal(gatewayLines.textNow('LEAD', batch), whole);
    assert.equal(agents.heldLines.textNow('LEAD', batch), whole);
    agents.heldLines.done('LEAD', batch, 'typed');
    assert.equal(gatewayLines.textNow('LEAD', batch), batch, 'forgotten once it is typed');
  });
});

test('FR-SBOARD-024 AC-6 what the gateway kept back for a session that closed is forgotten', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.lead = 'LEAD';
    const taken = bench.agents.takeMessage(message({ prompt: LONG }))!;
    taken.settle('held');
    await turnOff(bench);
    assert.equal(bench.gatewayLines.textNow('LEAD', taken.text!), `${TAG} ${LONG}`);
    bench.gatewayLines.drop('LEAD');
    assert.equal(bench.gatewayLines.textNow('LEAD', taken.text!), taken.text);
  });
});
