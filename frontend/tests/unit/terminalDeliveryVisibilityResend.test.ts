import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { classifyWsFrame } from '../../src/utils/wsFrameDispatch.ts';
import { isTerminalBinaryControlMessage } from '../../src/utils/terminalBinaryNegotiationClient.ts';
import { createSessionResubscribeFence } from '../../src/utils/sessionResubscribe.ts';
import { createDeliveryVisibilityLedger } from '../../src/utils/terminalDeliveryVisibilityLedger.ts';

// Runs the production message callback and the production visibility flush, taken from the
// source by name, with their collaborators injected. Unit evidence, not browser E2E.
const path = new URL('../../src/contexts/WebSocketContext.tsx', import.meta.url);
const text = readFileSync(path, 'utf8');
const ast = ts.createSourceFile(path.pathname, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, ts.ArrowFunction>();
const recordGuards: ts.FunctionDeclaration[] = [];
function visit(node: ts.Node): void {
  if (
    ts.isVariableDeclaration(node)
    && ts.isIdentifier(node.name)
    && (node.name.text === 'handleMessage' || node.name.text === 'flushTerminalDeliveryVisibility')
  ) {
    assert.ok(node.initializer && ts.isCallExpression(node.initializer));
    assert.equal(node.initializer.expression.getText(ast), 'useCallback');
    const callback = node.initializer.arguments[0];
    assert.ok(callback && ts.isArrowFunction(callback));
    assert.equal(callbacks.has(node.name.text), false, `must find exactly one ${node.name.text}`);
    callbacks.set(node.name.text, callback);
  }
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'isCheckpointProtocolRecord') recordGuards.push(node);
  ts.forEachChild(node, visit);
}
visit(ast);
const handleMessageSource = callbacks.get('handleMessage');
const flushSource = callbacks.get('flushTerminalDeliveryVisibility');
assert.ok(handleMessageSource, 'must find the production message callback');
assert.ok(flushSource, 'must find the production visibility flush');
assert.equal(recordGuards.length, 1, 'must find the production record guard');
const compiled = ts.transpileModule([
  recordGuards[0].getText(ast),
  `const flushTerminalDeliveryVisibility = ${flushSource.getText(ast)};`,
  `const callback = ${handleMessageSource.getText(ast)};`,
].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

const OPEN = 1;

function harness(options: { deliveryAccepted?: boolean; checkpointApplied?: boolean } = {}) {
  const sent: unknown[] = [];
  const ledger = createDeliveryVisibilityLedger();
  const dependencies = {
    classifyWsFrame,
    isTerminalBinaryControlMessage,
    console: { warn: () => undefined },
    WebSocket: { OPEN },
    recordTerminalDebugEvent: () => undefined,
    resubscribeFenceRef: { current: createSessionResubscribeFence() },
    wsRef: { current: { readyState: OPEN } },
    sendOpenBrowserWebSocketMessage: (input: { message: unknown }) => { sent.push(input.message); },
    getClientWsResourceLimits: () => ({}),
    terminalDeliveryCapabilityRef: {
      current: { accepted: options.deliveryAccepted ?? true, connectionEpoch: 'epoch-a' },
    },
    terminalDeliveryVisibilityRef: { current: ledger },
    // The subscribed reply.
    channelRegistryRef: { current: { registerAll: () => [] } },
    channelEntriesFromSubscribed: () => [],
    sessionHandlersRef: { current: new Map() },
    activeSubscriptionsRef: { current: new Set() },
    pendingUnsubscribeTimersRef: { current: new Map() },
    graceBufferedSessionsRef: { current: new Map() },
    // The view negotiation reply. Parsing and applying it are covered by the checkpoint tests;
    // here the dispatcher only says whether the capability was applied.
    parseTerminalCheckpointServerMessage: (message: unknown) => ({ ok: true, message }),
    terminalCheckpointDispatchersRef: {
      current: {
        selectFreshCapability: (message: unknown) => message,
        setCapability: (message: unknown) => ((options.checkpointApplied ?? true) ? message : null),
      },
    },
    retainedMutationLeasesRef: { current: new Map() },
    reconcileTerminalCheckpointMutationLeases: (leases: unknown) => leases,
    controlConnectionIdRef: { current: null },
  };
  const callback = new Function(
    ...Object.keys(dependencies),
    `${compiled}\nreturn callback;`,
  )(...Object.values(dependencies)) as (event: { data: string }) => void;
  return {
    sent,
    ledger,
    dispatch: (message: unknown) => callback({ data: JSON.stringify(message) }),
  };
}

const subscribed = {
  type: 'subscribed',
  sessions: [{ sessionId: 'session-a', status: 'running', ready: true }],
};
const checkpointCapability = { type: 'terminal-checkpoint:capability', protocolVersion: 1 };

test('REL-BGSTAB-012 AC-11 the subscribed reply sends the current delivery visibility of every session again', () => {
  const h = harness();
  h.ledger.publish('session-a', false, 1);
  h.ledger.publish('session-b', true, 2);

  h.dispatch(subscribed);

  // The generation is the one the ledger already holds: the server recorded nothing for a
  // message it dropped before the subscribe, so the same generation replaces it.
  assert.deepEqual(h.sent, [
    {
      type: 'terminal-delivery:visibility',
      sessionId: 'session-a',
      visibilityGeneration: '1',
      isVisible: false,
      deliveryInterestRefCount: 1,
    },
    {
      type: 'terminal-delivery:visibility',
      sessionId: 'session-b',
      visibilityGeneration: '2',
      isVisible: true,
      deliveryInterestRefCount: 2,
    },
  ]);
});

test('REL-BGSTAB-012 AC-11 a finished view negotiation sends the current delivery visibility again', () => {
  const h = harness();
  h.ledger.publish('session-a', false, 1);

  h.dispatch(checkpointCapability);

  assert.deepEqual(h.sent, [{
    type: 'terminal-delivery:visibility',
    sessionId: 'session-a',
    visibilityGeneration: '1',
    isVisible: false,
    deliveryInterestRefCount: 1,
  }]);
});

test('REL-BGSTAB-012 AC-11 a view negotiation that was not applied sends no visibility', () => {
  const h = harness({ checkpointApplied: false });
  h.ledger.publish('session-a', false, 1);

  h.dispatch(checkpointCapability);

  assert.deepEqual(h.sent, []);
});

test('REL-BGSTAB-012 AC-11 a connection without the delivery capability sends no visibility on subscribed', () => {
  const h = harness({ deliveryAccepted: false });
  h.ledger.publish('session-a', false, 1);

  h.dispatch(subscribed);

  assert.deepEqual(h.sent, []);
});
