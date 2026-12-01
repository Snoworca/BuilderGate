// #321: a phone-only "Redraw screen" button at the front of the header's right-hand group. It calls the
// same redrawTerminal the terminal menu and Ctrl+Alt+R call, on the terminal in front, and its glyph
// turns once (0.4 s) so the press reads as a redraw rather than a page reload.
// Also the phone header's make-up (FR-UIDS-023 AC-7).
// docs/design/mobile-header-and-outside-files.html (#321). Runs through test:unit:header-dom.
// @req FR-UIDS-031
// @req FR-UIDS-023
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
const headerCss = readFileSync(new URL('../../src/components/Header/Header.css', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { Header } = await import('../../src/components/Header/Header.tsx');

const mounted: Array<() => Promise<void>> = [];
test.afterEach(async () => { for (const cleanup of mounted.splice(0)) await cleanup(); });

async function render(props: Record<string, unknown>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const base = { onLogout: () => {}, onOpenSettings: () => {}, activeWorkspaceName: 'Workspace 1', activeCwd: '/home/u/project' };
  await act(async () => { root.render(React.createElement(Header, { ...base, ...props })); });
  mounted.push(async () => { await act(async () => { root.unmount(); }); container.remove(); });
  return {
    container,
    rerender: async (next: Record<string, unknown>) => {
      await act(async () => { root.render(React.createElement(Header, { ...base, ...next })); });
    },
    redraw: () => container.querySelector('.header-redraw-button') as HTMLButtonElement | null,
    right: () => container.querySelector('.header-right') as HTMLElement,
  };
}

// @req FR-UIDS-031 AC-1
test('FR-UIDS-031 AC-1: on a phone the redraw button is the first button of the right-hand group, named "Redraw screen"', async () => {
  const view = await render({ isMobile: true, onRedrawScreen: () => {}, onOpenFileExplorer: () => {} });
  const button = view.redraw();
  assert.ok(button, 'drawn on a phone');
  assert.equal(view.right().querySelector('button'), button, 'first in the right-hand group, beside the workspace name');
  assert.equal(button.getAttribute('aria-label'), 'Redraw screen');
  assert.equal(button.getAttribute('title'), 'Redraw screen');
  assert.equal(button.type, 'button');
  assert.ok(button.classList.contains('icon-button-md'), 'a header icon button, so the phone header sizes apply');
  assert.ok(button.querySelector('svg'), 'draws the refresh glyph');
  assert.equal(en['header.redrawScreen'], 'Redraw screen');
  assert.equal(ko['header.redrawScreen'], '화면 다시 그리기');
  assert.doesNotMatch(en['header.redrawScreen'] + ko['header.redrawScreen'], /refresh|reload|새로고침/iu, 'never named after a page reload');
});

// @req FR-UIDS-031 AC-4
test('FR-UIDS-031 AC-4: a phone with no terminal in front draws no redraw button', async () => {
  const empty = await render({ isMobile: true });
  assert.equal(empty.redraw(), null);
  assert.match(appSource, /onRedrawScreen=\{activeTab && screen === 'workspace' \?/u, 'App passes nothing without an active tab or off the workspace screen');
});

// @req FR-UIDS-031 AC-5
test('FR-UIDS-031 AC-5: the desktop header has no redraw button', async () => {
  const desktop = await render({ isMobile: false, onRedrawScreen: () => {} });
  assert.equal(desktop.redraw(), null);
});

// @req FR-UIDS-023 AC-7
test('FR-UIDS-023 AC-7: a phone header holds redraw, file explorer, editor tray, to-do and messenger, in that order, and nothing else', async () => {
  const view = await render({
    isMobile: true,
    onRedrawScreen: () => {},
    onOpenFileExplorer: () => {},
    hasEditorWindows: true,
    editorTrayOpenCount: 2,
    todoButton: React.createElement('button', { type: 'button', className: 'icon-button icon-button-md header-action-button', 'aria-label': 'To-do' }),
    messengerButton: React.createElement('button', { type: 'button', className: 'icon-button icon-button-md header-action-button header-messenger-button', 'aria-label': 'Messenger' }),
    onToggleViewMode: () => {},
    sessionSaveState: { kind: 'save', disabled: false },
    onSessionSave: () => {},
    onOpenCommandPresetManager: () => {},
    memoryIndexIndicator: React.createElement('span', { className: 'memory-index-pill' }),
  });
  const names = [...view.right().querySelectorAll(':scope > button')].map((button) => button.getAttribute('aria-label'));
  assert.deepEqual(names, ['Redraw screen', en['header.fileExplorer'], en['header.editorWindows'], 'To-do', 'Messenger']);
  assert.equal(view.container.querySelector('.memory-index-pill'), null);
  assert.ok(view.container.querySelector('.header-left .hamburger-button'), 'the menu button stays on the left');
});

// @req FR-UIDS-031 AC-2
test('FR-UIDS-031 AC-2: a press redraws once per press and never reloads the page', async () => {
  let calls = 0;
  const view = await render({ isMobile: true, onRedrawScreen: () => { calls += 1; } });
  await act(async () => { view.redraw()!.click(); });
  assert.equal(calls, 1);
  await act(async () => { view.redraw()!.click(); });
  assert.equal(calls, 2);
});

// @req FR-UIDS-031 AC-2
test('FR-UIDS-031 AC-2: App wires the button to redrawTerminal on the tab in front, only while the workspace screen shows', () => {
  assert.match(appSource, /onRedrawScreen=\{activeTab && screen === 'workspace' \? \(\) => redrawTerminal\(activeTab\.id\) : undefined\}/u);
});

// @req FR-UIDS-031 AC-3
test('FR-UIDS-031 AC-3: each press turns the glyph once; a second press starts the turn again', async () => {
  const view = await render({ isMobile: true, onRedrawScreen: () => {} });
  assert.equal(view.redraw()!.querySelector('svg.is-spinning'), null, 'still before the first press');
  await act(async () => { view.redraw()!.click(); });
  const first = view.redraw()!.querySelector('svg.is-spinning');
  assert.ok(first, 'turning after a press');
  await act(async () => { view.redraw()!.click(); });
  const second = view.redraw()!.querySelector('svg.is-spinning');
  assert.ok(second);
  assert.notEqual(second, first, 'a fresh glyph, so the animation runs again');
});

// @req FR-UIDS-031 AC-3
test('FR-UIDS-031 AC-3: the glyph turns only on a press, not when the button is drawn again after being away', async () => {
  const redraw = () => {};
  const view = await render({ isMobile: true, onRedrawScreen: redraw });
  await act(async () => { view.redraw()!.click(); });
  assert.ok(view.redraw()!.querySelector('svg.is-spinning'), 'control: a press turns it');
  // The settings screen, or a workspace with no tab, takes the button away; coming back draws it again.
  await view.rerender({ isMobile: true });
  assert.equal(view.redraw() === null, true, 'away');
  await view.rerender({ isMobile: true, onRedrawScreen: redraw });
  assert.ok(view.redraw(), 'drawn again');
  // Never hand a rendered node to assert.equal: its fiber keys reach the whole tree.
  assert.equal(view.redraw()!.querySelector('svg.is-spinning') === null, true, 'no turn without a press');
  // So does turning the phone to a desktop layout and back.
  await act(async () => { view.redraw()!.click(); });
  await view.rerender({ isMobile: false, onRedrawScreen: redraw });
  await view.rerender({ isMobile: true, onRedrawScreen: redraw });
  assert.equal(view.redraw()!.querySelector('svg.is-spinning') === null, true, 'no turn after the layout came back');
});

// @req FR-UIDS-031 AC-3
test('FR-UIDS-031 AC-3: the turn is one 0.4 s revolution and does not run when the user asks for less motion', () => {
  assert.match(headerCss, /\.header-redraw-button \.is-spinning\s*\{[^}]*animation:\s*header-redraw-spin 0\.4s/u);
  assert.match(headerCss, /@keyframes header-redraw-spin\s*\{[^}]*rotate\(360deg\)/u);
  assert.match(headerCss, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.header-redraw-button \.is-spinning\s*\{[^}]*animation:\s*none/u);
});
