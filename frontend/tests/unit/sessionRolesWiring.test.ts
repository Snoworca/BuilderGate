// FR-MEM-010, FR-MEM-013, FR-MEM-014: App connects the role registry to the screen once - one
// useSessionRoles, its snapshot given to every session row through SessionRolesContext, and its
// request shown in LeadTakeoverDialog. App itself is not rendered in unit tests, so its source is read.
// @req FR-MEM-010 FR-MEM-013 FR-MEM-014
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const app = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');

// @req FR-MEM-014 AC-3
test('FR-MEM-014 AC-3: App reads the role registry through one useSessionRoles', () => {
  assert.equal(app.match(/useSessionRoles\(\)/g)?.length, 1);
});

// @req FR-MEM-013 AC-1
test('FR-MEM-013 AC-1: both MetadataRow render sites sit inside SessionRolesContext', () => {
  const open = app.indexOf('<SessionRolesContext.Provider value={sessionRoles.snapshot}>');
  const close = app.indexOf('</SessionRolesContext.Provider>');
  assert.ok(open >= 0 && close > open, 'the provider wraps the workspace stage');
  const rows = [...app.matchAll(/<MetadataRow\b/g)].map((m) => m.index ?? -1);
  const grid = readFileSync(new URL('../../src/components/Grid/MosaicTile.tsx', import.meta.url), 'utf8');
  assert.ok(rows.length >= 1 && rows.every((at) => at > open && at < close), 'the tab view row is inside');
  assert.ok(app.indexOf('<TerminalWorkspaceStage') > open && app.indexOf('<TerminalWorkspaceStage') < close, 'the grid tiles are inside');
  assert.match(grid, /<MetadataRow\b/, 'the grid tile draws the same row');
});

// @req FR-MEM-010 AC-1
test('FR-MEM-010 AC-1: App shows the pending request in LeadTakeoverDialog, one dialog per request', () => {
  assert.match(app, /sessionRoles\.takeover && \(\s*<LeadTakeoverDialog\s+key=\{sessionRoles\.takeover\.approval\.approvalId\}/);
  assert.match(app, /onApprove=\{sessionRoles\.approve\}/);
  assert.match(app, /onReject=\{sessionRoles\.reject\}/);
  assert.match(app, /onAcknowledge=\{sessionRoles\.acknowledge\}/);
});
