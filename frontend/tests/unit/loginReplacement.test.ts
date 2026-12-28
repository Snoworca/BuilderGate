import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

// SEC-BGSTAB-008: the browser's side of a password change and of a login ended elsewhere.

const stored = new Map<string, string>();
const events: string[] = [];
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  },
  window: { dispatchEvent: (event: Event) => { events.push(event.type); return true; } },
});
const { authApi, settingsApi } = await import('../../src/services/api.ts');
const { trackRefresh } = await import('../../src/services/refreshInFlight.ts');
const { tokenStorage } = await import('../../src/services/tokenStorage.ts');

const PASSWORD_PATCH = { auth: { currentPassword: 'a', newPassword: 'b', confirmPassword: 'b' } };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const bearerOf = (init?: RequestInit) => new Headers(init?.headers).get('Authorization');

beforeEach(() => {
  stored.clear();
  events.length = 0;
  tokenStorage.setToken('old', 60_000);
});

test('SEC-BGSTAB-008 AC-1: the screen that changes the password goes on with the new token', async () => {
  globalThis.fetch = async () => json(200, { changedKeys: ['auth.password'], login: { token: 'new', expiresIn: 90_000 } });
  const saved = await settingsApi.patchSettings(PASSWORD_PATCH);
  assert.equal(tokenStorage.getToken(), 'new');
  assert.equal(tokenStorage.getDurationMs(), 90_000);
  assert.deepEqual(saved, { changedKeys: ['auth.password'] }, 'the token does not travel on into the screen state');
});

test('SEC-BGSTAB-008 AC-1: a request refused while the password changes waits for the new token', async () => {
  let answerSave!: () => void;
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'PATCH') {
      await new Promise<void>((resolve) => { answerSave = resolve; });
      return json(200, { changedKeys: ['auth.password'], login: { token: 'new', expiresIn: 90_000 } });
    }
    return bearerOf(init) === 'Bearer new' ? json(200, { authenticated: true }) : json(401, {});
  };
  const save = settingsApi.patchSettings(PASSWORD_PATCH);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const other = authApi.getStatus();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(events, [], 'no logout while the save is running');
  answerSave();
  await save;
  assert.deepEqual(await other, { authenticated: true });
  assert.deepEqual(events, []);
});

test('SEC-BGSTAB-008 AC-1: the change waits for a refresh in flight and sends its token', async () => {
  const sent: Array<string | null> = [];
  globalThis.fetch = async (_input, init) => { sent.push(bearerOf(init)); return json(200, { changedKeys: [] }); };
  let finish!: () => void;
  void trackRefresh(new Promise<void>((resolve) => { finish = () => { tokenStorage.setToken('refreshed', 60_000); resolve(); }; }));
  const save = settingsApi.patchSettings(PASSWORD_PATCH);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(sent, []);
  finish();
  await save;
  assert.deepEqual(sent, ['Bearer refreshed']);
});

test('SEC-BGSTAB-008 AC-1: a password change refused as logged out ends without waiting for itself', async () => {
  globalThis.fetch = async () => json(401, {});
  await assert.rejects(settingsApi.patchSettings(PASSWORD_PATCH));
  assert.deepEqual(events, ['auth-expired']);
});

test('SEC-BGSTAB-008 AC-2: asking for the login after it was ended elsewhere leads to the login screen', async () => {
  globalThis.fetch = async () => json(401, {});
  assert.deepEqual(await authApi.getStatus(), { authenticated: false });
  assert.deepEqual(events, ['auth-expired']);
  assert.equal(tokenStorage.getToken(), null);
});
