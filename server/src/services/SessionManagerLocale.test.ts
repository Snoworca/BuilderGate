// FR-BGSTAB-042: a server started without a locale (launchd, Homebrew services) still gives its
// terminal shells a UTF-8 locale, or `ls` prints non-ASCII file names as `???`.
import assert from 'node:assert/strict';
import test from 'node:test';

import { SessionManager } from './SessionManager.js';

const LOCALE_KEYS = ['LC_ALL', 'LC_CTYPE', 'LANG'] as const;

function spawnEnv(platform: NodeJS.Platform, locale: Partial<Record<(typeof LOCALE_KEYS)[number], string>>) {
  const saved = Object.fromEntries(LOCALE_KEYS.map((key) => [key, process.env[key]]));
  for (const key of LOCALE_KEYS) delete process.env[key];
  Object.assign(process.env, locale);
  let env: Record<string, string> = {};
  const manager = new SessionManager({
    pty: { termName: 'xterm-256color', defaultCols: 80, defaultRows: 24, useConpty: true, scrollbackLines: 100, maxSnapshotBytes: 1024, shell: 'sh' },
    session: { idleDelayMs: 200 },
  }, {
    platform,
    isCommandAvailableFn: () => true,
    spawnPty: ((_file: string, _args: string[], options: { env: Record<string, string> }) => {
      env = options.env;
      return { pid: 4244, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
    }) as never,
  });
  try {
    const id = manager.createSession('locale', platform === 'win32' ? 'cmd' : 'sh').id;
    manager.deleteSession(id, 'direct-session-delete');
    manager.stopAllCwdWatching();
  } finally {
    for (const key of LOCALE_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
  return env;
}

test('FR-BGSTAB-042 AC-1: macOS without a locale gets LANG=en_US.UTF-8', () => {
  assert.equal(spawnEnv('darwin', {}).LANG, 'en_US.UTF-8');
  assert.equal(spawnEnv('darwin', { LANG: '' }).LANG, 'en_US.UTF-8');
});

test('FR-BGSTAB-042 AC-1: Linux without a locale gets LANG=C.UTF-8', () => {
  assert.equal(spawnEnv('linux', {}).LANG, 'C.UTF-8');
});

test('FR-BGSTAB-042 AC-2: a locale the server already has is left alone', () => {
  assert.equal(spawnEnv('darwin', { LANG: 'ko_KR.UTF-8' }).LANG, 'ko_KR.UTF-8');
  const ctype = spawnEnv('darwin', { LC_CTYPE: 'UTF-8' });
  assert.equal(ctype.LC_CTYPE, 'UTF-8');
  assert.equal(ctype.LANG, undefined);
  const all = spawnEnv('linux', { LC_ALL: 'de_DE.UTF-8' });
  assert.equal(all.LC_ALL, 'de_DE.UTF-8');
  assert.equal(all.LANG, undefined);
});

test('FR-BGSTAB-042 AC-3: Windows hosts get no locale variable', () => {
  assert.equal(spawnEnv('win32', {}).LANG, undefined);
});
