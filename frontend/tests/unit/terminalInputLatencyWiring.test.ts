// OBS-BGSTAB-012 AC-4 AC-5 AC-6 (#327): the real TerminalView feeds the input latency probe
// at its input, live output and IME composition points, with one tracker per view.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { installTerminalViewModuleMocks, renderTerminalView, type FakeTerminalState } from './terminalViewHarness.ts';

type Call = { method: string; tracker: unknown; arg?: unknown };
const calls: Call[] = [];
let reportingStarted = 0;
const registered = new Set<unknown>();

const realProbe = await import('../../src/utils/inputLatencyProbe.ts');
mock.module('../../src/utils/inputLatencyProbe.ts', {
  namedExports: {
    ...realProbe,
    inputLatencyProbe: {
      noteInput: (tracker: unknown, data: unknown) => { calls.push({ method: 'noteInput', tracker, arg: data }); },
      noteSubmitOutcome: (tracker: unknown, outcome: unknown) => { calls.push({ method: 'noteSubmitOutcome', tracker, arg: outcome }); },
      noteOutputWritten: (tracker: unknown, data: unknown) => { calls.push({ method: 'noteOutputWritten', tracker, arg: data }); },
      registerTracker: (tracker: unknown) => {
        registered.add(tracker);
        return () => { registered.delete(tracker); };
      },
      noteCompositionStart: (tracker: unknown) => { calls.push({ method: 'noteCompositionStart', tracker }); },
      noteCompositionUpdate: (tracker: unknown) => { calls.push({ method: 'noteCompositionUpdate', tracker }); },
      noteCompositionEnd: (tracker: unknown, committed: unknown) => { calls.push({ method: 'noteCompositionEnd', tracker, arg: committed }); },
      takeReport: () => null,
    },
    ensureInputLatencyReporting: () => { reportingStarted += 1; },
  },
});

const state: FakeTerminalState = {
  selection: '', keyHandler: null, dataHandler: null, writes: [],
  clearSelectionCalls: 0, pasted: [], bracketedPasteMode: false, oscHandlers: new Map(),
};
installTerminalViewModuleMocks(state, { sent: [] });

interface Handle { submitOutput(data: string): void; releasePending(): void }

test('OBS-BGSTAB-012 AC-4 AC-5 AC-6: input, live output and composition reach the probe with one tracker', async () => {
  const ref: { current: unknown } = { current: null };
  const rendered = await renderTerminalView({ state, ref });
  try {
    assert.ok(reportingStarted >= 1, 'the page reporter is started when a terminal view mounts');

    calls.length = 0;
    assert.ok(state.dataHandler);
    state.dataHandler('a');
    const input = calls.find(call => call.method === 'noteInput');
    assert.ok(input, 'a typed key is noted');
    assert.equal(input.arg, 'a', 'with the data that was sent');
    const tracker = input.tracker;
    assert.ok(tracker && typeof tracker === 'object');
    const outcome = calls.find(call => call.method === 'noteSubmitOutcome');
    assert.ok(outcome, 'its submit outcome is noted');
    assert.equal(outcome.tracker, tracker);
    // Before the restore boundary is released the view holds typed input in its own queue.
    assert.equal(outcome.arg, 'queued');
    assert.ok(calls.indexOf(input) < calls.indexOf(outcome), 'the key is timed before it is submitted');

    // The view starts behind its restore boundary; release it so output is live.
    (ref.current as Handle).releasePending();
    await rendered.flush();
    await rendered.flush();
    calls.length = 0;
    (ref.current as Handle).submitOutput('a');
    await rendered.flush();
    await rendered.flush();
    const written = calls.find(call => call.method === 'noteOutputWritten');
    assert.ok(written, 'live output written to xterm is noted');
    assert.equal(written.tracker, tracker);
    const writtenText = typeof written.arg === 'string' ? written.arg : new TextDecoder().decode(written.arg as Uint8Array);
    assert.equal(writtenText, 'a', 'with the written data (text or bytes), for the echo match');
    assert.ok(registered.has(tracker), 'the view registers its tracker for the periodic report');

    calls.length = 0;
    state.dataHandler('\x1b[?1;2c'); // a device attributes reply xterm generates itself
    assert.equal(calls.some(call => call.method === 'noteInput'), false, 'a terminal query reply is not user input');

    calls.length = 0;
    const textarea = document.querySelector('textarea.xterm-helper-textarea');
    assert.ok(textarea instanceof HTMLTextAreaElement);
    const { CompositionEvent } = textarea.ownerDocument.defaultView as unknown as typeof globalThis;
    textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    textarea.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'ㄱ' }));
    textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '가' }));
    const start = calls.find(call => call.method === 'noteCompositionStart');
    const update = calls.find(call => call.method === 'noteCompositionUpdate');
    const end = calls.find(call => call.method === 'noteCompositionEnd');
    assert.ok(start && update && end, 'composition start, update and end are noted');
    assert.equal(start.tracker, tracker);
    assert.equal(update.tracker, tracker);
    assert.equal(end.tracker, tracker);
    assert.equal(end.arg, '가', 'the committed text');
  } finally {
    await rendered.unmount();
  }
  assert.equal(registered.size, 0, 'unmounting unregisters the tracker');
});
