import './i18nTestSetup.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { copyPendingTextToClipboard, type PendingClipboardDeps } from '../../src/utils/clipboardCopy.ts';
import { claimClipboardText } from '../../src/components/McpControlManager/mcpClaimClipboard.ts';

// FR-MCP-025 AC-6: issuing a connection code puts a ready-to-paste instruction on the clipboard.

test('FR-MCP-025 AC-6: the clipboard text names the claim tool and carries both values on their own lines', () => {
  const text = claimClipboardText({ sessionKey: 'sk_abc', claimCode: 'claim_xyz' });
  assert.match(text, /buildergate\.session\.claim/);
  assert.match(text, /^sessionKey: sk_abc$/m);
  assert.match(text, /^claimCode: claim_xyz$/m);
});

function fakeDeps(overrides: Partial<PendingClipboardDeps> = {}) {
  const log: string[] = [];
  const deps: PendingClipboardDeps = {
    writePending: async (pending) => { log.push(`item:${await pending}`); },
    writeText: async (text) => { log.push(`text:${text}`); },
    execCommandCopy: (text) => { log.push(`exec:${text}`); return true; },
    ...overrides,
  };
  return { deps, log };
}

test('FR-MCP-025 AC-6: the write is started before the text exists (Safari keeps the click gesture) and gets the text', async () => {
  const { deps, log } = fakeDeps();
  let resolveText!: (t: string) => void;
  const pending = new Promise<string>((r) => { resolveText = r; });
  const done = copyPendingTextToClipboard(pending, deps);
  resolveText('hello');
  await done;
  assert.deepEqual(log, ['item:hello']);
});

test('FR-MCP-025 AC-6: when the deferred write is refused, the text is copied the ordinary way', async () => {
  const { deps, log } = fakeDeps({ writePending: async () => { throw new Error('NotAllowedError'); } });
  await copyPendingTextToClipboard(Promise.resolve('hello'), deps);
  assert.deepEqual(log, ['text:hello']);
});

test('FR-MCP-025 AC-6: when nothing can copy, the copy reports failure instead of pretending', async () => {
  const { deps } = fakeDeps({
    writePending: async () => { throw new Error('no'); },
    writeText: async () => { throw new Error('no'); },
    execCommandCopy: () => false,
  });
  await assert.rejects(copyPendingTextToClipboard(Promise.resolve('hello'), deps));
});

test('FR-MCP-025 AC-6: the dialog copies on issue and keeps a copy button beside the code', () => {
  const src = readFileSync(new URL('../../src/components/McpControlManager/McpControlDialog.tsx', import.meta.url), 'utf8');
  const handler = src.slice(src.indexOf('const handleCreateSessionClaimCode'), src.indexOf('const handleCreateSessionClaimCode') + 1500);
  assert.match(handler, /copyPendingTextToClipboard\(/);
  assert.match(src, /mcp\.session\.copyClaim/);
});
