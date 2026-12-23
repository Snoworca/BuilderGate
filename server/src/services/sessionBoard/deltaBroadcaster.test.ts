// IR-SBOARD-001 AC-5: changed rows reach the browsers once per 250 ms window.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeltaBroadcaster } from './deltaBroadcaster.js';

test('IR-SBOARD-001 AC-5 one event per 250 ms window with the last value of each changed row, none without a change', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: string[] = [];
  const delta = createDeltaBroadcaster<{ sessionKey: string; goal: string }, { id: number; name?: string }>((type, data) => { sent.push(`${type} ${JSON.stringify(data)}`); });
  delta.changed({ sessions: [{ sessionKey: 'A', goal: 'one' }] });
  t.mock.timers.tick(200);
  delta.changed({ sessions: [{ sessionKey: 'A', goal: 'two' }, { sessionKey: 'B', goal: 'b' }], projects: [{ id: 1, name: 'P' }] });
  t.mock.timers.tick(49);
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  assert.equal(sent.join('\n'), 'session-meta:changed {"sessions":[{"sessionKey":"A","goal":"two"},{"sessionKey":"B","goal":"b"}],"projects":[{"id":1,"name":"P"}]}');
  t.mock.timers.tick(1000);
  delta.changed({ sessions: [] });
  t.mock.timers.tick(1000);
  assert.equal(sent.length, 1);
  delta.changed({ projects: [{ id: 2 }] });
  t.mock.timers.tick(250);
  assert.equal(sent[1], 'session-meta:changed {"sessions":[],"projects":[{"id":2}]}');
  delta.changed({ projects: [{ id: 2 }] });
  delta.stop();
  t.mock.timers.tick(250);
  assert.equal(sent.length, 2);
});
