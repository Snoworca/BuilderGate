// FR-MEM-025 AC-18: the notice over the bottom bar when a role was taken first or could not be changed,
// and the hidden sentence a screen reader hears after a change that worked. Rendered under jsdom; runs
// through test:unit:session-roles (tsx + asset stubs). docs/design/session-roles-menu.html ②
// @req FR-MEM-025
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { SessionRoleNotice } = await import('../../src/components/SessionRoles/SessionRoleNotice.tsx');
type Props = Parameters<typeof SessionRoleNotice>[0];

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => { for (const c of [...mounted]) await c(); });

async function render(props: Props) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(SessionRoleNotice, props)); });
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
  const rerender = async (next: Props) => { await act(async () => { root.render(React.createElement(SessionRoleNotice, next)); }); };
  return {
    rerender,
    toast: () => container.querySelector<HTMLElement>('.session-role-notice'),
    live: () => container.querySelector<HTMLElement>('.session-role-live'),
  };
}

// @req FR-MEM-025 AC-18
test('FR-MEM-025 AC-18: a lead taken first is named with its workspace', async () => {
  const view = await render({ notice: { id: 1, notice: { kind: 'taken', role: 'lead', name: 'claude-main', workspace: 'web-front' } }, announcement: null });
  const toast = view.toast()!;
  assert.ok(toast.textContent?.includes(en['sessionRole.taken.lead']));
  assert.ok(toast.textContent?.includes('Lead now: claude-main (web-front)'));
  assert.equal(toast.getAttribute('role'), null, 'the visible notice is not a live region of its own');
  assert.equal(toast.getAttribute('aria-hidden'), 'true', 'read once, through the standing region');
  assert.equal(view.live()!.textContent, `${en['sessionRole.taken.lead']} Lead now: claude-main (web-front)`);
});

// @req FR-MEM-025 AC-18
test('FR-MEM-025 AC-18: a lead whose workspace is not known is still named', async () => {
  const view = await render({ notice: { id: 1, notice: { kind: 'taken', role: 'lead', name: 'claude-main', workspace: null } }, announcement: null });
  assert.ok(view.toast()!.textContent?.includes('Lead now: claude-main'));
  assert.equal(view.toast()!.textContent?.includes('('), false);
});

// @req FR-MEM-025 AC-18
test('FR-MEM-025 AC-18: a coordinator taken first is named; any other failure asks to try again', async () => {
  const taken = await render({ notice: { id: 1, notice: { kind: 'taken', role: 'coordinator', name: 'shell', workspace: null } }, announcement: null });
  assert.ok(taken.toast()!.textContent?.includes(en['sessionRole.taken.coordinator']));
  assert.ok(taken.toast()!.textContent?.includes('Coordinator now: shell'));
  const failed = await render({ notice: { id: 2, notice: { kind: 'failed' } }, announcement: null });
  assert.ok(failed.toast()!.textContent?.includes(en['sessionRole.change.failed']));
  assert.ok(failed.toast()!.textContent?.includes(en['sessionRole.change.retry']));
});

// @req FR-MEM-025 AC-18
test('FR-MEM-025 AC-18: one standing live region reads every failure and every change', async () => {
  const view = await render({ notice: null, announcement: null });
  const live = view.live()!;
  assert.equal(live.getAttribute('role'), 'status');
  assert.equal(live.textContent, '', 'there before anything is said');
  await view.rerender({ notice: { id: 1, notice: { kind: 'failed' } }, announcement: null });
  assert.equal(view.live(), live, 'the same element');
  assert.equal(live.textContent, `${en['sessionRole.change.failed']} ${en['sessionRole.change.retry']}`);
  await view.rerender({ notice: null, announcement: { id: 2, action: 'clear-lead', name: 'codex-api' } });
  assert.equal(view.live(), live);
  assert.equal(live.textContent, 'codex-api is no longer the lead session');
  assert.equal(document.querySelectorAll('[role="status"]').length, 1, 'no second live region');
});

// @req FR-MEM-025 AC-18
test('FR-MEM-025 AC-18: a change that worked shows nothing and is read out once', async () => {
  const view = await render({ notice: null, announcement: { id: 3, action: 'set-lead', name: 'codex-api' } });
  assert.equal(view.toast(), null, 'the icon is the confirmation');
  assert.equal(view.live()!.getAttribute('role'), 'status');
  assert.equal(view.live()!.textContent, 'codex-api is now the lead session');
});

const css = readFileSync(new URL('../../src/components/SessionRoles/SessionRoles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const rule = (selector: string) => {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, `no rule for ${selector}`);
  return css.slice(at, css.indexOf('}', at));
};

// @req FR-MEM-025 AC-18
test('FR-MEM-025 AC-18: the notice sits low in the middle, in the toast colours, and lets the pointer through', () => {
  const box = rule('.session-role-notice');
  assert.match(box, /position:\s*absolute/);
  assert.match(box, /left:\s*50%/);
  assert.match(box, /bottom:\s*44px/);
  assert.match(box, /background:\s*var\(--toast-bg\)/);
  assert.match(box, /color:\s*var\(--toast-fg\)/);
  assert.match(box, /pointer-events:\s*none/);
});
