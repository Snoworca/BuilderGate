// FR-ARCH-016 AC-6: opened from the iPhone home screen, BuilderGate covers the whole
// screen and keeps its content out of the status bar and the home indicator itself,
// so the bottom row (the git status row) shows from launch on iOS 26.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  STANDALONE_CLASS,
  installStandaloneViewport,
  isStandaloneDisplay,
  safeViewportSize,
  type StandaloneDocumentLike,
  type StandaloneWindowLike,
} from '../../src/utils/standaloneViewport.ts';

const TAB_VIEWPORT = 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no';

function fakeWindow(opts: { iosStandalone?: boolean; displayModeStandalone?: boolean }): StandaloneWindowLike {
  return {
    navigator: opts.iosStandalone === undefined ? {} : { standalone: opts.iosStandalone },
    matchMedia: (query: string) => ({
      matches: query === '(display-mode: standalone)' && opts.displayModeStandalone === true,
    }),
  };
}

function fakeDocument(viewport: string | null): StandaloneDocumentLike & { content(): string | null; classes: Set<string> } {
  let content = viewport;
  const classes = new Set<string>();
  const meta = viewport === null ? null : {
    getAttribute: (name: string) => (name === 'content' ? content : null),
    setAttribute: (name: string, value: string) => { if (name === 'content') content = value; },
  };
  return {
    querySelector: (selector: string) => (selector === 'meta[name="viewport"]' ? meta : null),
    documentElement: { classList: { add: (name: string) => { classes.add(name); } } },
    content: () => content,
    classes,
  };
}

test('FR-ARCH-016 AC-6: a home-screen app is detected by navigator.standalone or the display mode', () => {
  assert.equal(isStandaloneDisplay(fakeWindow({ iosStandalone: true })), true);
  assert.equal(isStandaloneDisplay(fakeWindow({ displayModeStandalone: true })), true);
  assert.equal(isStandaloneDisplay(fakeWindow({ iosStandalone: false })), false);
  assert.equal(isStandaloneDisplay(fakeWindow({})), false);
});

test('FR-ARCH-016 AC-6: in the home-screen app the viewport covers the screen and the root is marked', () => {
  const doc = fakeDocument(TAB_VIEWPORT);
  assert.equal(installStandaloneViewport(fakeWindow({ iosStandalone: true }), doc), true);
  assert.equal(doc.content(), `${TAB_VIEWPORT}, viewport-fit=cover`);
  assert.deepEqual([...doc.classes], [STANDALONE_CLASS]);
});

test('FR-ARCH-016 AC-6: installing twice adds viewport-fit once', () => {
  const doc = fakeDocument(TAB_VIEWPORT);
  const win = fakeWindow({ iosStandalone: true });
  installStandaloneViewport(win, doc);
  installStandaloneViewport(win, doc);
  assert.equal(doc.content(), `${TAB_VIEWPORT}, viewport-fit=cover`);
});

test('FR-ARCH-016 AC-4: in a browser tab the viewport and the root stay as they were', () => {
  const doc = fakeDocument(TAB_VIEWPORT);
  assert.equal(installStandaloneViewport(fakeWindow({ iosStandalone: false }), doc), false);
  assert.equal(doc.content(), TAB_VIEWPORT);
  assert.equal(doc.classes.size, 0);
});

test('FR-ARCH-016 AC-6: the status bar is translucent, so the app owns the area under it', () => {
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  const tag = html.match(/<meta[^>]*name="apple-mobile-web-app-status-bar-style"[^>]*>/)?.[0] ?? '';
  assert.match(tag, /content="black-translucent"/);
});

test('FR-ARCH-016 AC-6: the standalone root keeps content inside the safe area, and main.tsx installs it before render', () => {
  const css = readFileSync(new URL('../../src/styles/globals.css', import.meta.url), 'utf8');
  const rule = css.match(new RegExp(`html\\.${STANDALONE_CLASS}\\s*\\{[^}]*\\}`))?.[0] ?? '';
  for (const side of ['top', 'right', 'bottom', 'left']) {
    assert.match(rule, new RegExp(`env\\(safe-area-inset-${side}`), `html.${STANDALONE_CLASS} pads the ${side} inset`);
  }
  const locked = css.match(new RegExp(`html\\.${STANDALONE_CLASS} \\.app\\.app--viewport-locked\\s*\\{[^}]*\\}`))?.[0] ?? '';
  assert.match(locked, /padding-top:\s*env\(safe-area-inset-top/, 'the keyboard-locked app also clears the status bar');

  // 2026-11-19 on a real iPhone (iOS 26): the home-screen app sometimes got innerHeight
  // and 100% = 812 on an 874 screen (the screen minus the status bar) while it was still
  // drawn from the top, so the whole app sat 62 px too high with an empty strip below.
  // 100lvh measured 874 in that state and equals 100% when iOS sizes the page right.
  assert.match(rule, /height:\s*100lvh/, `html.${STANDALONE_CLASS} is as tall as the whole screen`);

  const main = readFileSync(new URL('../../src/main.tsx', import.meta.url), 'utf8');
  const install = main.indexOf('installStandaloneViewport(window, document)');
  assert.ok(install >= 0, 'main.tsx installs the standalone viewport');
  assert.ok(install < main.indexOf('createRoot('), 'before the first render');
});

// 2026-11-19 on a real iPhone: in the home-screen app the messenger window could not be
// closed and the workspace menu's add button could not be reached. Both sat at the top
// of the screen, under the translucent status bar (FR-ARCH-016 AC-7).
test('FR-ARCH-016 AC-7: windows that fill the screen are sized to the safe area in the home-screen app only', () => {
  const win = { innerWidth: 402, innerHeight: 812 };
  assert.deepEqual(safeViewportSize(win, false, () => ({ width: 1, height: 1 })), { width: 402, height: 812 }, 'a browser tab keeps innerWidth x innerHeight');
  assert.deepEqual(safeViewportSize(win, true, () => ({ width: 402, height: 778 })), { width: 402, height: 778 }, 'the home-screen app takes the measured safe area');
  assert.deepEqual(safeViewportSize(win, true, () => null), { width: 402, height: 812 }, 'no measurement falls back to the window');

  for (const file of ['../../src/components/dialog/WindowDialog.tsx', '../../src/components/Messenger/messengerFormat.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /readSafeViewportSize\(\)/, `${file} sizes windows by the safe area`);
  }
});

test('FR-ARCH-016 AC-7: overlays fixed to the screen stay clear of the status bar in the home-screen app', () => {
  const css = readFileSync(new URL('../../src/styles/globals.css', import.meta.url), 'utf8');
  const ruleFor = (selector: string) =>
    css.match(new RegExp(`html\\.${STANDALONE_CLASS} ${selector.replace(/\./g, '\\.')}\\s*[,{][^}]*\\}`))?.[0] ?? '';
  assert.match(ruleFor('.window-dialog-layer'), /top:\s*env\(safe-area-inset-top/, 'the window layer starts below the status bar');
  assert.match(ruleFor('.window-dialog-layer'), /height:\s*calc\(100lvh/, 'the window layer ends above the home indicator');
  for (const selector of ['.mobile-drawer', '.git-mobile', '.todo-panel--mobile']) {
    assert.match(ruleFor(selector), /padding-top:\s*env\(safe-area-inset-top/, `${selector} pads the status bar`);
    assert.match(ruleFor(selector), /padding-bottom:\s*env\(safe-area-inset-bottom/, `${selector} pads the home indicator`);
  }
  assert.match(ruleFor('.settings-page'), /top:\s*calc\(48px \+ env\(safe-area-inset-top/, 'settings start below the header');
  assert.match(ruleFor('.msgr-toast-host'), /top:\s*calc\(64px \+ env\(safe-area-inset-top/, 'messenger toasts start below the header');
});

test('FR-ARCH-016 AC-7: the full-screen decision view keeps its close button clear of the status bar in the home-screen app (#438)', () => {
  const css = readFileSync(new URL('../../src/styles/globals.css', import.meta.url), 'utf8');
  const ruleFor = (selector: string) =>
    css.match(new RegExp(`html\\.${STANDALONE_CLASS} ${selector.replace(/\./g, '\\.')}\\s*[,{][^}]*\\}`))?.[0] ?? '';
  for (const selector of ['.decision-surface-mobile', '.decision-surface-page']) {
    assert.match(ruleFor(selector), /padding-top:\s*env\(safe-area-inset-top/, `${selector} pads the status bar`);
    assert.match(ruleFor(selector), /padding-bottom:\s*env\(safe-area-inset-bottom/, `${selector} pads the home indicator`);
  }
  assert.match(ruleFor('.decision-mobile-bar'), /padding-bottom:\s*var\(--sp-2\)/, 'the pager does not add the home indicator twice');
});
