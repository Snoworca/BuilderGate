// FR-MSG-014: the contacts dialog's receiving notices, rendered under jsdom. Run with tsx and the asset stub loader, as test:unit:git-viewer does.
// These replace the source-text checks in messengerWindowModel.test.ts that only looked for the helper names in ContactsDialog.tsx.
import test from 'node:test';
import assert from 'node:assert/strict';
import { React, cleanupAll, fakeServer, render, settle, stateOf, useFakeServer } from './msgrDomHarness.ts';
import type { MessengerState } from '../../src/components/Messenger/messengerTypes.ts';

const { ContactsDialog } = await import('../../src/components/Messenger/ContactsDialog.tsx');

let restoreFetch = () => {};
test.beforeEach(() => {
  const server = fakeServer({});
  // GET /lan fails: the dialog has only what the messenger state carried.
  restoreFetch = useFakeServer({
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).endsWith('/api/messenger/lan') && (init?.method ?? 'GET') === 'GET'
      ? new Response(JSON.stringify({ ok: false, code: 'INTERNAL_ERROR' }), { status: 500, headers: { 'Content-Type': 'application/json' } })
      : server.fetch(input, init))) as typeof fetch,
  });
});
test.afterEach(async () => { await cleanupAll(); restoreFetch(); });

async function openContacts(lan: MessengerState['lan']) {
  await render(React.createElement(ContactsDialog, { state: stateOf([], { lan }), onClose: () => undefined, onChanged: () => undefined }));
  await settle(20);
  return document.body.textContent ?? '';
}

const DEFAULT_ON = 'Accepting company-network connections is on by default. Windows may ask whether to allow it through the firewall; if it does, allow it.';
const PORT_LINE = "The messenger uses the company-network port (3334). The MCP port is used by this PC's agents and MCP remote links.";

// C-FND-002
// @req FR-MSG-014 AC-9
test('FR-MSG-014 AC-9: receiving that is on by default tells the user Windows may ask to allow the firewall', async () => {
  const text = await openContacts({ receiving: true, port: 3334, receivingByDefault: true });
  assert.equal(text.includes(DEFAULT_ON), true, 'the default-on notice is shown from the messenger state alone');
  assert.equal(text.includes('If Windows Firewall asks, allow it.'), false, 'not the short hint of a saved choice');
});

// @req FR-MSG-014 AC-9
test('FR-MSG-014 AC-9: a saved choice keeps the short firewall hint', async () => {
  const text = await openContacts({ receiving: true, port: 3334 });
  assert.equal(text.includes('If Windows Firewall asks, allow it.'), true);
  assert.equal(text.includes(DEFAULT_ON), false);
});

// C-FND-002
// @req FR-MSG-014 AC-8
test('FR-MSG-014 AC-8: the contacts dialog states its port and purpose in one line, and hides it while the port is unknown', async () => {
  assert.equal((await openContacts({ receiving: true, port: 3334 })).includes(PORT_LINE), true, 'the line names the port');
  await cleanupAll();
  const unknown = await openContacts({ receiving: false });
  assert.equal(unknown.includes('The messenger uses the company-network port'), false, 'no line while the port is unknown');
  assert.equal(unknown.includes('port ()'), false, 'never an empty port');
});
