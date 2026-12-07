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

const visibilityOf = (sessionId: string, generation: string, isVisible: boolean) => ({
  type: 'terminal-delivery:visibility',
  sessionId,
  visibilityGeneration: generation,
  isVisible,
  deliveryInterestRefCount: 1,
});

// Three sessions are on the ledger and each reply names only session-b.
function harnessWithThreeSessions(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options);
  h.ledger.publish('session-a', false, 1);
  h.ledger.publish('session-b', false, 1);
  h.ledger.publish('session-c', true, 1);
  return h;
}

const subscribedForSessionB = {
  type: 'subscribed',
  sessions: [{ sessionId: 'session-b', status: 'running', ready: true }],
};
const checkpointCapabilityForSessionB = {
  type: 'terminal-checkpoint:capability',
  protocolVersion: 1,
  registeredViews: [{ sessionId: 'session-b', viewGeneration: 1 }],
};

test('REL-BGSTAB-012 AC-11 the subscribed reply sends the delivery visibility of its sessions again and of no other session', () => {
  const h = harnessWithThreeSessions();

  h.dispatch(subscribedForSessionB);

  // The generation is the one the ledger already holds: the server recorded nothing for a
  // message it dropped before the subscribe, so the same generation replaces it.
  assert.deepEqual(h.sent, [visibilityOf('session-b', '2', false)]);
});

test('REL-BGSTAB-012 AC-11 a session the subscribed reply reports as an error sends no visibility', () => {
  const h = harnessWithThreeSessions();

  h.dispatch({
    type: 'subscribed',
    sessions: [
      { sessionId: 'session-a', status: 'error', ready: false },
      { sessionId: 'session-b', status: 'running', ready: true },
    ],
  });

  assert.deepEqual(h.sent, [visibilityOf('session-b', '2', false)]);
});

test('REL-BGSTAB-012 AC-11 a finished view negotiation sends the delivery visibility of its registered views again and of no other session', () => {
  const h = harnessWithThreeSessions();

  h.dispatch(checkpointCapabilityForSessionB);

  assert.deepEqual(h.sent, [visibilityOf('session-b', '2', false)]);
});

test('REL-BGSTAB-012 AC-11 a view negotiation that registered no view sends no visibility', () => {
  const h = harnessWithThreeSessions();

  h.dispatch({ type: 'terminal-checkpoint:capability', protocolVersion: 1 });

  assert.deepEqual(h.sent, []);
});

test('REL-BGSTAB-012 AC-11 a view negotiation that was not applied sends no visibility', () => {
  const h = harnessWithThreeSessions({ checkpointApplied: false });

  h.dispatch(checkpointCapabilityForSessionB);

  assert.deepEqual(h.sent, []);
});

test('REL-BGSTAB-012 AC-11 a connection without the delivery capability sends no visibility on subscribed', () => {
  const h = harnessWithThreeSessions({ deliveryAccepted: false });

  h.dispatch(subscribedForSessionB);

  assert.deepEqual(h.sent, []);
});

test('REL-BGSTAB-012 AC-1 an accepted delivery capability still sends the visibility of every session', () => {
  const h = harnessWithThreeSessions({ deliveryAccepted: false });

  h.dispatch({ type: 'terminal-delivery:capability', accepted: true, connectionEpoch: 'epoch-b' });

  assert.deepEqual(h.sent, [
    visibilityOf('session-a', '1', false),
    visibilityOf('session-b', '2', false),
    visibilityOf('session-c', '3', true),
  ]);
});
