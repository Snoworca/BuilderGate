// FR-SBOARD-004 AC-1 AC-2 AC-3: the usage limit notice on a stopped agent's screen, as Claude Code draws it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { limitResetAt, readLimitNotice } from './usageLimitNotice.js';

const COMPOSER = [
  '                                                              ● high · /effort',
  '────────────────────────────────────────────────────── hot-fix 3373 ─',
  '❯',
  '─────────────────────────────────────────────────────────────────────',
  '  hot-fix 3373 |  repo-hotfix-3373 | Opus 5',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 5 agents',
];
const screen = (...rows: string[]) => [...rows, ...COMPOSER].join('\n');
const NOTICE = "  ⎿  You've hit your 5-hour limit · resets 4:40am (Asia/Seoul)";
const CREDITS = '     /usage-credits to request more usage from your admin.';

test('FR-SBOARD-004 AC-1 the notice of the last turn is found, wide or wrapped on a phone', () => {
  assert.deepEqual(readLimitNotice(screen('❯ run the tests', '', NOTICE, CREDITS, '')), { text: "You've hit your 5-hour limit · resets 4:40am (Asia/Seoul)", continues: false });
  assert.deepEqual(readLimitNotice(screen('● Agent "x" failed:', "  error: You've hit your 5-hour limit ·", '  resets 2:30am (Asia/Seoul) (error type', '  rate_limit, HTTP 429)',
    "  ⎿  You've hit your 5-hour limit · resets", '     2:30am (Asia/Seoul)', '     /usage-credits to request more usage', '     from your admin.')),
  { text: "You've hit your 5-hour limit · resets 2:30am (Asia/Seoul)", continues: false });
  assert.equal(readLimitNotice(screen("  ⎿  You've hit your weekly", '     limit · resets Dec 17, 2am', '     (Asia/Seoul)', '', '✻ Worked for 3m 2s'))?.text, "You've hit your weekly limit · resets Dec 17, 2am (Asia/Seoul)");
  assert.equal(readLimitNotice(screen("  ⎿  You've hit your monthly spend limit", CREDITS))?.text, "You've hit your monthly spend limit");
});

test('FR-SBOARD-004 AC-1 AC-4 an agent that waits for the reset by itself says so under the composer', () => {
  assert.deepEqual(readLimitNotice(['● Working on it', '─────────────────────', '❯', '─────────────────────',
    '  ⚠ Usage limit reached · limit resets 2:10am', '    Continuing automatically at 2:10am · esc to cancel', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')),
  { text: 'Usage limit reached · limit resets 2:10am', continues: true });
});

test('FR-SBOARD-004 AC-2 a notice that something followed, or that is only quoted, is not one', () => {
  assert.equal(readLimitNotice(screen(NOTICE, CREDITS, '', '❯ 계속해', '')), null);
  assert.equal(readLimitNotice(screen(NOTICE, '', '● I went on with the tests.')), null);
  assert.equal(readLimitNotice(screen("● The screen says You've hit your 5-hour limit · resets 4:40am (Asia/Seoul).")), null);
  assert.equal(readLimitNotice(screen('● The agent ended with this error:', "  You've hit your 5-hour limit · resets 4:40am (Asia/Seoul)")), null);
  assert.equal(readLimitNotice(screen('● Done.')), null);
});

test('FR-SBOARD-004 AC-3 the reset is the nearest such time after the stop, in the zone the notice names', () => {
  const at = (text: string, from: string) => limitResetAt(text, new Date(from))?.toISOString() ?? null;
  // 19:13Z is 04:13 the next morning in Seoul.
  assert.equal(at("You've hit your 5-hour limit · resets 4:40am (Asia/Seoul)", '2026-12-08T19:13:00Z'), '2026-12-08T19:40:00.000Z');
  assert.equal(at("You've hit your 5-hour limit · resets 12am (Asia/Seoul)", '2026-12-09T12:14:00Z'), '2026-12-09T15:00:00.000Z');
  assert.equal(at("You've hit your 5-hour limit · resets 12:30pm (Asia/Seoul)", '2026-12-09T15:00:00Z'), '2026-12-10T03:30:00.000Z');
  assert.equal(at("You've hit your weekly limit · resets Dec 17, 2am (Asia/Seoul)", '2026-12-11T17:00:00Z'), '2026-12-16T17:00:00.000Z');
  assert.equal(at("You've hit your weekly limit · resets Dec 17, 2am (Asia/Seoul)", '2026-12-20T00:00:00Z'), '2026-12-16T17:00:00.000Z', 'a date that has passed stays the date it was');
  assert.equal(at("You've hit your weekly limit · resets Jan 2, 2am (Asia/Seoul)", '2026-12-30T00:00:00Z'), '2027-01-01T17:00:00.000Z');
  assert.equal(at("You've hit your 5-hour limit · resets 3am (America/New_York)", '2026-07-01T00:00:00Z'), '2026-07-01T07:00:00.000Z');
  assert.equal(at("You've hit your monthly spend limit", '2026-12-09T12:14:00Z'), null);
  assert.equal(at("You've hit your 5-hour limit · resets 3am (Not/AZone)", '2026-07-01T00:00:00Z'), null);
  const local = limitResetAt('Usage limit reached · limit resets 2:10am', new Date('2026-12-09T12:14:00Z'));
  assert.deepEqual([local?.getHours(), local?.getMinutes()], [2, 10], 'without a zone it is the time of this computer');
});

test('FR-SBOARD-004 AC-1 AC-3 the limit of an organization and a reset in another year are read', () => {
  assert.equal(readLimitNotice(screen("  ⎿  You've hit your org's monthly usage limit"))?.text, "You've hit your org's monthly usage limit");
  assert.equal(readLimitNotice(screen("  ⎿  You've hit your channel's monthly spend limit", CREDITS))?.text, "You've hit your channel's monthly spend limit");
  const text = "You've hit your weekly limit · resets Jan 2, 2027, 2am (Asia/Seoul)";
  assert.equal(readLimitNotice(screen(`  ⎿  ${text}`))?.text, text);
  assert.equal(limitResetAt(text, new Date('2026-12-30T00:00:00Z'))?.toISOString(), '2027-01-01T17:00:00.000Z');
});

test('FR-SBOARD-004 AC-4 an agent that goes on by itself is known from one row, and from a row without the time', () => {
  assert.deepEqual(readLimitNotice(screen('  ⚠ Usage limit reached · limit resets 2:10am · Continuing automatically at 2:10am · esc to cancel')),
    { text: 'Usage limit reached · limit resets 2:10am', continues: true });
  assert.deepEqual(readLimitNotice(`${screen(NOTICE, CREDITS)}\n  ⚠ Usage limit reached · set to continue automatically at 4:40am`),
    { text: "You've hit your 5-hour limit · resets 4:40am (Asia/Seoul)", continues: true });
});

test('FR-SBOARD-004 AC-2 an answer that begins with the notice and goes on is not one', () => {
  assert.equal(readLimitNotice(screen("● You've hit your 5-hour limit · resets 4:40am (Asia/Seoul) 라는 안내가 떠서 멈췄습니다.")), null);
  assert.equal(readLimitNotice(screen("● You've hit your 5-hour limit · resets 4:40am", '  (Asia/Seoul) is what the other session', '  printed.')), null);
});
