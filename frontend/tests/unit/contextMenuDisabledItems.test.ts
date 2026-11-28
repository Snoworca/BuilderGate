// Reproduces #275: disabled context-menu items without an action must stay in the rendered menu.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installCatalog } from '../../src/i18n/i18n.ts';
import { normalizeContextMenuItems } from '../../src/components/ContextMenu/contextMenuModel.ts';
import { buildGitChipMenu } from '../../src/components/Git/gitChipMenu.ts';

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
installCatalog('en', en);

const noop = () => undefined;
const clean = {
  repo: true as const, root: 'C:/r', subdir: '', branch: 'main', detached: false, head: 'a'.repeat(40), upstream: null, ahead: 0, behind: 0,
  base: null, compare: { blocked: 'noBase' } as const, operation: null,
  counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, paths: 0 }, untrackedScan: 'normal' as const, checkedAt: 1,
};

test('FR-ARCH-001 AC-5 AC-6 AC-7 repro #275: a disabled item without an action stays in the normalized menu with its reason', () => {
  const items = buildGitChipMenu({
    summary: clean as never, cwdHidden: false,
    onOpen: noop, onOpenWorktree: noop, onCompare: noop, onCopy: noop, onCopyPath: noop, onPathMenu: noop,
  });
  const rendered = normalizeContextMenuItems(items);
  const disabled = rendered.filter((item) => 'disabled' in item && item.disabled);
  assert.deepEqual(
    disabled.map((item) => ('label' in item ? item.label : '')),
    [en['git.menu.uncommittedNone'], en['git.menu.compareNone']],
  );
  assert.ok(disabled.every((item) => 'description' in item && typeof item.description === 'string' && item.description.length > 0));
  // AC-6: the caller keeps them visible without a no-op click handler.
  assert.ok(items.filter((item) => 'disabled' in item && item.disabled).every((item) => !('onClick' in item) || item.onClick === undefined));
});
