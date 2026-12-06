// FR-USAGE-007 AC-1 AC-2 AC-3 AC-7 AC-8 AC-9 (#364): the sidebar usage block -- one cell per
// account with records in a two-column grid, two 6 px bars (5-hour on top, weekly below) with
// their percentages and no "5h"/"1w" text, a tooltip with the account name, and one line when
// nothing is recorded. FR-UIDS-016 AC-4: the folded rail shows the same cells, bars only.
//
// The layout decisions live in pure functions (usageCellModel.ts); the cell itself is a hookless
// component run from its source with its imports injected, like workspaceSidebarCollapse.test.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as React from 'react';
import ts from 'typescript';
import { koCatalog } from './i18nTestSetup.ts';
import { t } from '../../src/i18n/i18n.ts';
import type { UsageAccountView, UsageState } from '../../src/components/UsageLimits/usageLimitsTypes.ts';

type UsageView = UsageState['view'];
const model = () => import('../../src/components/UsageLimits/usageCellModel.ts');
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

function account(partial: Partial<UsageAccountView>): UsageAccountView {
  return { accountKey: 'a', unknownAccount: false, label: 'a@x', source: 'windows', observedAt: 1000, stale: false, loggedOut: false, windows: [], ...partial };
}
const win = (kind: 'fiveHour' | 'weekly', usedPercent: number, level: 'plenty' | 'low' | 'critical' = 'plenty', reset = false, resetsAt: number | null = 5000) =>
  ({ kind, usedPercent, remainingPercent: 100 - usedPercent, level, resetsAt, reset });
const both = [win('fiveHour', 10), win('weekly', 20)];

test('FR-USAGE-007 AC-1: every logged-in account with records gets a cell -- Claude then Codex, Windows, local, WSL, then name, unknown last', async () => {
  const { usageCells } = await model();
  const view: UsageView = { agents: [
    { agent: 'codex', accounts: [account({ accountKey: 'x1', label: 'Plus', source: 'wsl', windows: both })] },
    { agent: 'claude', accounts: [
      account({ accountKey: 'unk', unknownAccount: true, label: '', source: 'windows', windows: both }),
      account({ accountKey: 'wsl', label: 'a@wsl', source: 'wsl', windows: both }),
      account({ accountKey: 'loc', label: 'a@local', source: 'local', windows: both }),
      account({ accountKey: 'win-z', label: 'z@x', source: 'windows', windows: both }),
      account({ accountKey: 'win-b', label: 'b@x', source: 'windows', windows: both }),
      account({ accountKey: 'gone', label: 'gone@x', loggedOut: true, windows: both }),
      account({ accountKey: 'empty', label: 'empty@x', windows: [] }),
    ] },
  ] };
  assert.deepEqual(usageCells(view, 'en').map((cell) => [cell.agent, cell.account.accountKey]), [
    ['claude', 'win-b'], ['claude', 'win-z'], ['claude', 'loc'], ['claude', 'wsl'], ['claude', 'unk'], ['codex', 'x1'],
  ]);
});

test('FR-USAGE-007 AC-1: names sort in the active UI language, and an agent with no records has no cell at all', async () => {
  const { usageCells } = await model();
  const view: UsageView = { agents: [
    { agent: 'claude', accounts: [account({ accountKey: 'na', label: '나', windows: both }), account({ accountKey: 'ga', label: '가', windows: both })] },
    { agent: 'codex', accounts: [account({ accountKey: 'cx', windows: [] })] },
  ] };
  assert.deepEqual(usageCells(view, 'ko').map((cell) => cell.account.accountKey), ['ga', 'na']);
  assert.deepEqual(usageCells({ agents: [] }, 'ko'), [], 'nothing recorded: no cells, not two empty ones');
});

test('FR-USAGE-007 AC-8: an agent with several accounts numbers them beside the mark; an unknown account reads ?', async () => {
  const { usageCells } = await model();
  const view: UsageView = { agents: [
    { agent: 'claude', accounts: [
      account({ accountKey: 'c', label: 'c', source: 'wsl', windows: both }),
      account({ accountKey: 'u', unknownAccount: true, label: '', windows: both }),
      account({ accountKey: 'a', label: 'a', windows: both }),
    ] },
    { agent: 'codex', accounts: [account({ accountKey: 'x', windows: both })] },
  ] };
  assert.deepEqual(usageCells(view, 'en').map((cell) => [cell.account.accountKey, cell.index]), [['a', '1'], ['c', '2'], ['u', '?'], ['x', '']]);
});

test('FR-USAGE-007 AC-2: the top bar is the 5-hour window and the bottom the weekly one; a reset window counts as 0 and plenty', async () => {
  const { usageCells, cellWindows } = await model();
  const view: UsageView = { agents: [{ agent: 'claude', accounts: [account({ windows: [win('weekly', 61.6, 'low'), win('fiveHour', 90, 'critical', true)] })] }] };
  const [cell] = usageCells(view, 'en');
  assert.deepEqual(cellWindows(cell).map((w) => [w.kind, w.usedPercent, w.level]), [['fiveHour', 0, 'plenty'], ['weekly', 62, 'low']]);
});

test('FR-USAGE-007 AC-7: one window left -- the other bar and % are gone and the cell centres the one left at the same height', async () => {
  const { usageCells, cellWindows, usageCellClassName } = await model();
  const view: UsageView = { agents: [
    { agent: 'claude', accounts: [account({ accountKey: 'both', windows: both, stale: true })] },
    { agent: 'codex', accounts: [account({ accountKey: 'week', windows: [win('weekly', 35)] })] },
  ] };
  const [full, weekOnly] = usageCells(view, 'en');
  assert.deepEqual(cellWindows(weekOnly).map((w) => w.kind), ['weekly']);
  assert.equal(weekOnly.fiveHour, null);
  assert.equal(usageCellClassName(weekOnly, 'grid'), 'usage-cell usage-cell-single');
  assert.equal(usageCellClassName(full, 'grid'), 'usage-cell usage-stale', 'AC-2: a stale cell is dimmed');
  assert.equal(usageCellClassName(weekOnly, 'rail'), 'usage-rail-cell usage-cell-single');

  const css = read('../../src/components/UsageLimits/UsageLimits.css').replace(/\/\*[\s\S]*?\*\//gu, '');
  assert.match(rule(css, '.usage-cell'), /grid-template-rows:\s*12px 12px/u);
  assert.match(rule(css, '.usage-cell.usage-cell-single'), /grid-template-rows:\s*26px/u, 'one 26 px row: the same 34 px cell, its content on the centre line');
  assert.match(rule(css, '.usage-rail-bars'), /justify-content:\s*center/u);
});

test('FR-USAGE-007 AC-2: a used window of 1% or more is drawn at least 2 px wide', async () => {
  const { barWidth } = await model();
  assert.equal(barWidth(0), '0%');
  assert.equal(barWidth(1), 'max(2px, 1%)');
  assert.equal(barWidth(100), 'max(2px, 100%)');
});

test('FR-USAGE-007 AC-8: the aria-label names the agent, its number, the account, where, and both windows with their reset', async () => {
  const { usageCells, cellLabel } = await model();
  const now = 1_000_000;
  const view: UsageView = { agents: [{ agent: 'claude', accounts: [
    account({ accountKey: 'a', label: 'a@x', windows: both }),
    account({ accountKey: 'b', label: 'alex@example.com', source: 'wsl', windows: [win('fiveHour', 71, 'low', false, now + 38 * 60_000)] }),
    account({ accountKey: 'u', unknownAccount: true, label: '', source: 'wsl', windows: [win('weekly', 9, 'plenty', false, null)] }),
  ] }] };
  const [, second, unknown] = usageCells(view, 'ko');
  assert.equal(cellLabel(second, now), 'Claude 2 · alex@example.com · WSL — 5시간 71% · 38분 후, 주간 기록 없음. 눌러서 자세히 보기');
  assert.equal(cellLabel(unknown, now), 'Claude · 계정 미상 · WSL — 5시간 기록 없음, 주간 9%. 눌러서 자세히 보기');
  assert.ok(koCatalog['usage.cell.group'], 'the group name is in the catalog');
});

test('FR-USAGE-007 AC-8: the tooltip opens 0.3 s after the mouse arrives, at once on focus, pins on a tap and closes outside', async () => {
  const { TIP_HOVER_DELAY_MS, nextTip } = await model();
  assert.equal(TIP_HOVER_DELAY_MS, 300);
  const hovered = nextTip(null, { type: 'hoverElapsed', key: 'a' });
  assert.deepEqual(hovered, { key: 'a', pinned: false });
  assert.equal(nextTip(hovered, { type: 'leave', key: 'a' }), null);
  assert.deepEqual(nextTip(hovered, { type: 'leave', key: 'b' }), hovered, 'leaving another cell leaves this one open');
  assert.deepEqual(nextTip(null, { type: 'focus', key: 'b' }), { key: 'b', pinned: false });
  assert.equal(nextTip({ key: 'b', pinned: false }, { type: 'blur', key: 'b' }), null);

  const pinned = nextTip(null, { type: 'tap', key: 'a' });
  assert.deepEqual(pinned, { key: 'a', pinned: true });
  assert.deepEqual(nextTip(pinned, { type: 'leave', key: 'a' }), pinned, 'a pinned tooltip stays');
  assert.deepEqual(nextTip(pinned, { type: 'hoverElapsed', key: 'b' }), pinned);
  assert.deepEqual(nextTip(pinned, { type: 'tap', key: 'b' }), { key: 'b', pinned: true }, 'tapping another cell moves it');
  assert.equal(nextTip(pinned, { type: 'tap', key: 'a' }), null, 'tapping the same cell again closes it');
  assert.equal(nextTip(pinned, { type: 'outside' }), null);
  assert.equal(nextTip(pinned, { type: 'escape' }), null);
  assert.equal(nextTip(hovered, { type: 'open' }), null, 'opening the detail closes it');
});

// --- the cell, rendered ---

type ElementProps = { [key: string]: unknown; children?: React.ReactNode };
type AnyElement = React.ReactElement<ElementProps>;

function component(path: string, name: string, dependencies: Record<string, unknown>) {
  const url = new URL(path, import.meta.url);
  const ast = ts.createSourceFile(url.pathname, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = ast.statements.filter(ts.isFunctionDeclaration).filter((node) => node.name?.text === name);
  assert.equal(found.length, 1, path + ' declares ' + name + ' once');
  const code = found[0].getText(ast).replace(/^export\s+/u, '');
  const output = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
  const injected = { t, ...dependencies };
  return new Function('React', ...Object.keys(injected), output + '\nreturn ' + name + ';')(React, ...Object.values(injected)) as (props: Record<string, unknown>) => React.ReactNode;
}

function elements(tree: React.ReactNode, match: (element: AnyElement) => boolean): AnyElement[] {
  const found: AnyElement[] = [];
  React.Children.forEach(tree, (child) => {
    if (!React.isValidElement<ElementProps>(child)) return;
    if (match(child)) found.push(child);
    found.push(...elements(child.props.children, match));
  });
  return found;
}
const withClass = (name: string) => (element: AnyElement) =>
  typeof element.props.className === 'string' && element.props.className.split(/\s+/u).includes(name);
function texts(tree: React.ReactNode): string[] {
  const out: string[] = [];
  React.Children.forEach(tree, (child) => {
    if (typeof child === 'string' || typeof child === 'number') out.push(String(child));
    else if (React.isValidElement<ElementProps>(child)) out.push(...texts(child.props.children));
  });
  return out;
}
function rule(css: string, selector: string): string {
  const bodies: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    if (match[1].split(',').map((part) => part.trim()).includes(selector)) bodies.push(match[2]);
  }
  assert.ok(bodies.length > 0, 'UsageLimits.css styles ' + selector);
  return bodies.join('\n');
}

async function cellView() {
  const m = await model();
  return component('../../src/components/UsageLimits/UsageCells.tsx', 'UsageCellView', {
    AgentMark: 'agent-mark', cellLabel: m.cellLabel, cellWindows: m.cellWindows, usageCellClassName: m.usageCellClassName, barWidth: m.barWidth,
  });
}

test('FR-USAGE-007 AC-2 AC-7: a grid cell holds the mark, a bar and a % per recorded window, coloured by level, and no 5h/1w text', async () => {
  const { usageCells } = await model();
  const view: UsageView = { agents: [
    { agent: 'claude', accounts: [account({ accountKey: 'r', windows: [win('fiveHour', 93, 'critical'), win('weekly', 78, 'low')] })] },
    { agent: 'codex', accounts: [account({ accountKey: 'w', windows: [win('weekly', 35)] })] },
  ] };
  const [red, weekOnly] = usageCells(view, 'ko');
  const render = await cellView();
  const tree = render({ cell: red, variant: 'grid', now: 0, handlers: {} });
  const [button] = elements(tree, (element) => element.type === 'button');
  assert.equal(button.props['aria-label'], 'Claude · a@x · Windows — 5시간 93% · 1분 후, 주간 78% · 1분 후. 눌러서 자세히 보기');
  assert.equal(elements(tree, (element) => element.type === 'agent-mark').length, 1);
  const bars = elements(tree, withClass('usage-cell-bar'));
  assert.deepEqual(bars.map((bar) => bar.props.className), ['usage-cell-bar usage-critical', 'usage-cell-bar usage-low']);
  assert.deepEqual(elements(tree, withClass('usage-cell-pct')).map((pct) => [pct.props.className, texts(pct.props.children).join('')]), [
    ['usage-cell-pct usage-critical', '93%'], ['usage-cell-pct usage-low', '78%'],
  ]);
  const shown = texts(tree).join(' ');
  assert.doesNotMatch(shown, /5h|1w|5시간|주간/u, 'no window names inside the cell');

  const single = render({ cell: weekOnly, variant: 'grid', now: 0, handlers: {} });
  assert.equal(elements(single, withClass('usage-cell-bar')).length, 1, 'AC-7: the missing window draws no bar');
  assert.deepEqual(elements(single, withClass('usage-cell-pct')).map((pct) => texts(pct.props.children).join('')), ['35%'], 'and no %');
  assert.ok(withClass('usage-cell-single')(elements(single, (element) => element.type === 'button')[0]));
});

test('FR-UIDS-016 AC-4: a rail cell shows the mark, its number and the two short bars without any %', async () => {
  const { usageCells } = await model();
  const view: UsageView = { agents: [{ agent: 'claude', accounts: [
    account({ accountKey: 'a', label: 'a', windows: [win('fiveHour', 93, 'critical'), win('weekly', 20)] }),
    account({ accountKey: 'b', label: 'b', windows: [win('weekly', 20)] }),
  ] }] };
  const [first, second] = usageCells(view, 'ko');
  const render = await cellView();
  const tree = render({ cell: first, variant: 'rail', now: 0, handlers: {} });
  assert.equal(elements(tree, withClass('usage-rail-bar')).length, 2);
  assert.equal(elements(tree, withClass('usage-cell-pct')).length, 0, 'no %');
  assert.doesNotMatch(texts(tree).join(''), /%/u);
  assert.deepEqual(texts(elements(tree, withClass('usage-cell-idx'))[0]?.props.children).join(''), '1');
  assert.ok(String(elements(tree, (element) => element.type === 'button')[0].props['aria-label']).includes('5시간 93%'), 'the % is in the label');
  const one = render({ cell: second, variant: 'rail', now: 0, handlers: {} });
  assert.equal(elements(one, withClass('usage-rail-bar')).length, 1);
});

test('FR-USAGE-007 AC-1 AC-2: two equal columns adding rows, 6 px bars, coloured percentages, rail bars 28x4 -- all from tokens', () => {
  const css = read('../../src/components/UsageLimits/UsageLimits.css').replace(/\/\*[\s\S]*?\*\//gu, '');
  assert.match(rule(css, '.usage-grid'), /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(0,\s*1fr\)/u);
  assert.match(rule(css, '.usage-cell-bar'), /height:\s*6px/u);
  assert.match(rule(css, '.usage-cell-bar.usage-plenty .usage-cell-fill'), /background:\s*var\(--fg-muted\)/u);
  assert.match(rule(css, '.usage-cell-bar.usage-low .usage-cell-fill'), /background:\s*var\(--warn\)/u);
  assert.match(rule(css, '.usage-cell-bar.usage-critical .usage-cell-fill'), /background:\s*var\(--danger\)/u);
  assert.match(rule(css, '.usage-cell-pct'), /font-variant-numeric:\s*tabular-nums/u);
  assert.match(rule(css, '.usage-cell-pct.usage-low'), /color:\s*var\(--warn-text\)/u);
  const critical = rule(css, '.usage-cell-pct.usage-critical');
  assert.match(critical, /color:\s*var\(--danger-text\)/u);
  assert.match(critical, /font-weight:\s*var\(--fw-semibold\)/u);
  assert.match(rule(css, '.usage-rail-bar'), /width:\s*28px[\s\S]*height:\s*4px|height:\s*4px[\s\S]*width:\s*28px/u);
  assert.match(rule(css, '.usage-cell.usage-stale'), /opacity/u);
  const block = css.slice(css.indexOf('.usage-grid'));
  assert.doesNotMatch(block, /#[0-9a-f]{3,8}\b|rgba?\(/iu, 'no raw colour (CON-UIDS-001)');
});

test('FR-USAGE-007 AC-1 AC-3 AC-8 AC-9: the panel wraps the cells in a usage-limits group, opens the detail, and shows one line when nothing is recorded', () => {
  const panel = read('../../src/components/UsageLimits/UsageLimitsPanel.tsx');
  assert.match(panel, /role="group" aria-label=\{t\('usage\.cell\.group'\)\}/u);
  assert.match(panel, /usageCells\(state\.view\)/u);
  assert.match(panel, /className="usage-empty"[\s\S]{0,200}t\('usage\.cell\.noRecords'\)/u, 'AC-9: the no-records line');
  assert.match(panel, /setTimeout\([\s\S]{0,80}TIP_HOVER_DELAY_MS\)/u, 'AC-8: the hover delay');
  assert.match(panel, /dialogId="usage-limits-detail"/u);
  assert.doesNotMatch(panel, /'-%'|compactUsage/u, 'the #299 one-line row is gone');
  for (const catalog of ['../../public/locales/messages.en.json', '../../public/locales/messages.ko.json']) {
    const json = JSON.parse(read(catalog)) as Record<string, string>;
    for (const key of ['usage.cell.group', 'usage.cell.noRecords', 'usage.cell.label', 'usage.cell.window', 'usage.cell.noWindow', 'usage.cell.openHint', 'usage.cell.openDetail']) {
      assert.ok(json[key], catalog + ' has ' + key);
    }
  }
});

// --- review fixes (H1, M2, L8) ---

test('FR-UIDS-016 AC-4 FR-USAGE-007 AC-8: the tooltip stays inside the window -- rail bottom cell, grid top cell, narrow screen', async () => {
  const { tipPlacement } = await model();
  const tip = { width: 244, height: 117 };
  const inside = (p: { left: number; top: number }, viewport: { width: number; height: number }, what: string) => {
    assert.ok(p.top >= 0 && p.top + tip.height <= viewport.height, what + ': vertical ' + JSON.stringify(p));
    assert.ok(p.left >= 0 && p.left + tip.width <= viewport.width, what + ': horizontal ' + JSON.stringify(p));
  };
  const desktop = { width: 1280, height: 844 };
  const railBottom = tipPlacement({ left: 5, right: 51, top: 800, bottom: 836 }, 'rail', desktop, tip);
  inside(railBottom, desktop, 'rail bottom cell');
  assert.ok(railBottom.left >= 51, 'the rail tooltip opens to the right of the cell');
  const railTop = tipPlacement({ left: 5, right: 51, top: 300, bottom: 336 }, 'rail', desktop, tip);
  assert.equal(railTop.top, 300, 'with room, the rail tooltip lines up with the cell');

  const gridTop = tipPlacement({ left: 8, right: 109, top: 20, bottom: 54 }, 'grid', desktop, tip);
  inside(gridTop, desktop, 'grid top cell');
  assert.ok(gridTop.top >= 54, 'no room above: it goes below the cell');
  const gridLow = tipPlacement({ left: 8, right: 109, top: 700, bottom: 734 }, 'grid', desktop, tip);
  inside(gridLow, desktop, 'grid low cell');
  assert.ok(gridLow.top + tip.height <= 700, 'with room above it sits above the cell');

  const narrow = { width: 300, height: 600 };
  inside(tipPlacement({ left: 200, right: 290, top: 400, bottom: 434 }, 'grid', narrow, tip), narrow, 'narrow screen');
  const short = { width: 1280, height: 100 };
  const squeezed = tipPlacement({ left: 5, right: 51, top: 60, bottom: 96 }, 'rail', short, tip);
  assert.ok(squeezed.top >= 0, 'a window shorter than the tooltip keeps its top on screen');
});

async function tipView() {
  const m = await model();
  return component('../../src/components/UsageLimits/UsageCells.tsx', 'UsageTip', {
    AgentMark: 'agent-mark', Fragment: React.Fragment, SOURCE_KEYS: { windows: 'usage.source.windows', wsl: 'usage.source.wsl', local: 'usage.source.local' },
    WINDOW_KEYS: { fiveHour: 'usage.window.fiveHour', weekly: 'usage.window.weekly' },
    ageText: m.ageText, resetText: m.resetText, cellAccountName: m.cellAccountName, cellAgentName: m.cellAgentName,
  });
}

test('FR-USAGE-007 AC-8: the tooltip names the account, where and when it was read, and both windows with % and reset', async () => {
  const { usageCells } = await model();
  const now = 10_000_000;
  const view: UsageView = { agents: [{ agent: 'claude', accounts: [
    account({ accountKey: 'a', label: 'a@x', windows: both }),
    account({ accountKey: 'b', label: 'alex@example.com', source: 'wsl', observedAt: now - 3 * 60_000, stale: true,
      windows: [win('fiveHour', 71, 'low', false, now + 38 * 60_000)] }),
  ] }] };
  const [, second] = usageCells(view, 'ko');
  const render = await tipView();
  const tree = render({ cell: second, now, pinned: false, style: {}, tipRef: null, onOpenDetail: () => {} });
  const text = texts(tree).join('');
  assert.ok(text.includes('alex@example.com'), 'account name');
  assert.ok(text.includes('Claude 2'), 'agent and number');
  assert.ok(text.includes('WSL'), 'where');
  assert.ok(text.includes('3분 전'), 'when it was read');
  assert.ok(withClass('usage-tip-stale')(elements(tree, withClass('usage-tip-stale'))[0]), 'a stale age is marked');
  const rows = elements(tree, withClass('usage-tip-rows'))[0];
  assert.deepEqual(texts(rows.props.children), ['5시간', '71%', '38분 후', '주간', '', '기록 없음']);
  assert.deepEqual(elements(tree, withClass('usage-tip-v')).map((v) => v.props.className), ['usage-tip-v usage-low', 'usage-tip-v']);
  assert.ok(texts(elements(tree, withClass('usage-tip-foot'))[0]?.props.children).join('').includes('자세히'), 'hover: a hint to press');
  assert.equal(elements(tree, (element) => element.type === 'button').length, 0);

  let opened = 0;
  const pinned = render({ cell: second, now, pinned: true, style: {}, tipRef: null, onOpenDetail: () => { opened += 1; } });
  const [open] = elements(pinned, (element) => element.type === 'button');
  assert.equal(texts(open.props.children).join(''), '자세히 보기');
  (open.props.onClick as () => void)();
  assert.equal(opened, 1, 'pinned: the button opens the detail');
});

test('FR-USAGE-007 AC-8: an unknown account reads ? beside the mark in --fg-faint, not in italics', async () => {
  const { usageCells } = await model();
  const view: UsageView = { agents: [{ agent: 'codex', accounts: [account({ accountKey: 'u', unknownAccount: true, label: '', windows: both })] }] };
  const [cell] = usageCells(view, 'ko');
  const render = await cellView();
  const tree = render({ cell, variant: 'grid', now: 0, handlers: {} });
  const [idx] = elements(tree, withClass('usage-cell-idx'));
  assert.equal(texts(idx.props.children).join(''), '?');
  assert.equal(idx.props.className, 'usage-cell-idx usage-cell-idx-unknown');
  const css = read('../../src/components/UsageLimits/UsageLimits.css').replace(/\/\*[\s\S]*?\*\//gu, '');
  const unknown = rule(css, '.usage-cell-idx-unknown');
  assert.match(unknown, /color:\s*var\(--fg-faint\)/u);
  assert.doesNotMatch(unknown, /font-style/u);
});
