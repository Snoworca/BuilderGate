// FR-MEM-013, FR-MEM-014, FR-MEM-025, FR-MEM-026, FR-MEM-028: App connects the role registry to the
// screen once - one useSessionRoles, its snapshot given to every session row and tab through
// SessionRolesContext, its menu items given to the terminal menu in both modes, and its notice shown
// over the bottom bar. App itself is not rendered in unit tests, so its source is read.
// @req FR-MEM-013 FR-MEM-014 FR-MEM-025 FR-MEM-026 FR-MEM-028
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { test } from 'node:test';

const SRC = new URL('../../src/', import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, SRC), 'utf8');
const app = read('App.tsx');
const mosaic = read('components/Grid/MosaicContainer.tsx');
const open = app.indexOf('<SessionRolesContext.Provider value={sessionRoles.snapshot}>');
const close = app.indexOf('</SessionRolesContext.Provider>');

// @req FR-MEM-014 AC-3
test('FR-MEM-014 AC-3: App reads the role registry through one useSessionRoles', () => {
  assert.equal(app.match(/useSessionRoles\(\)/g)?.length, 1);
});

// @req FR-MEM-013 AC-1
test('FR-MEM-013 AC-1: both MetadataRow render sites sit inside SessionRolesContext', () => {
  assert.ok(open >= 0 && close > open, 'the provider wraps the workspace stage');
  const rows = [...app.matchAll(/<MetadataRow\b/g)].map((m) => m.index ?? -1);
  assert.ok(rows.length >= 1 && rows.every((at) => at > open && at < close), 'the tab view row is inside');
  assert.ok(app.indexOf('<TerminalWorkspaceStage') > open && app.indexOf('<TerminalWorkspaceStage') < close, 'the grid tiles are inside');
  assert.match(read('components/Grid/MosaicTile.tsx'), /<MetadataRow\b/, 'the grid tile draws the same row');
});

// @req FR-MEM-028 AC-1 AC-7
test('FR-MEM-028 AC-1 AC-7: the tab bar sits inside SessionRolesContext too', () => {
  const bar = app.indexOf('<WorkspaceTabBar');
  assert.ok(bar > open && bar < close, 'the tab icons read the same registry as the bottom bar');
});

// @req FR-MEM-025 AC-1
test('FR-MEM-025 AC-1: the tab-mode menu offers the role items of the tab it was opened on', () => {
  const call = app.slice(app.indexOf('buildTerminalContextMenuItems({'), app.indexOf('});', app.indexOf('buildTerminalContextMenuItems({')));
  assert.match(call, /roleMenu: sessionRoles\.menuFor\(targetTab\)/);
  const deps = app.slice(app.indexOf('});', app.indexOf('buildTerminalContextMenuItems({')), app.indexOf(']);', app.indexOf('buildTerminalContextMenuItems({')));
  assert.match(deps, /sessionRoles\.menuFor/, 'a change in another window redraws an open menu');
});

// @req FR-MEM-025 AC-1
test('FR-MEM-025 AC-1: the grid-mode menu offers the role items of the tile it was opened on', () => {
  assert.match(app, /<MosaicContainer[\s\S]*?roleMenuFor=\{sessionRoles\.menuFor\}[\s\S]*?\/>/);
  const at = mosaic.indexOf('buildTerminalContextMenuItems({');
  const call = mosaic.slice(at, mosaic.indexOf('});', at));
  assert.match(call, /roleMenu: tab && roleMenuFor \? roleMenuFor\(tab\) : undefined/);
  const deps = mosaic.slice(mosaic.indexOf('});', at), mosaic.indexOf('],', mosaic.indexOf('});', at)));
  assert.match(deps, /roleMenuFor/);
});

// @req FR-MEM-025 AC-18
test('FR-MEM-025 AC-18: App shows the role notice inside the workspace screen', () => {
  const screen = app.indexOf('className="workspace-screen"');
  const notice = app.indexOf('<SessionRoleNotice notice={sessionRoles.notice} announcement={sessionRoles.announcement} />');
  assert.ok(screen >= 0 && notice > screen, 'over the workspace, not over the whole window');
});

const sourceFiles = (dir: URL): string[] => readdirSync(dir).flatMap((name) => {
  const child = new URL(name, dir);
  return statSync(child).isDirectory() ? sourceFiles(new URL(`${name}/`, dir)) : [child.pathname];
});

// @req FR-MEM-026 AC-3 AC-4
test('FR-MEM-026 AC-3 AC-4: no lead replacement dialog, no approval call and no settings card are left', () => {
  assert.equal(existsSync(new URL('components/SessionRoles/LeadTakeoverDialog.tsx', SRC)), false);
  const leftovers = sourceFiles(SRC).filter((file) => /\.(tsx?|css)$/.test(file))
    .filter((file) => /LeadTakeover|lead-takeover|roles\/approvals|approval-closed|pendingApprovals|sessionRoles\.approvalTimeoutSeconds|settings\.sessionRoles\./.test(readFileSync(file, 'utf8')));
  assert.deepEqual(leftovers, []);
});

// @req FR-MEM-026 AC-6
test('FR-MEM-026 AC-6: the takeover and settings card words are gone from both catalogs', () => {
  for (const lang of ['en', 'ko']) {
    const catalog = JSON.parse(readFileSync(new URL(`../../public/locales/messages.${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>;
    assert.deepEqual(Object.keys(catalog).filter((key) => key.startsWith('sessionRole.takeover.') || key.startsWith('settings.sessionRoles.')), [], lang);
  }
});
