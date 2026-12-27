// SEC-BGSTAB-008: changing the password on the settings screen ends every other login.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { Config } from '../types/config.types.js';
import { createAuthMiddleware } from '../middleware/authMiddleware.js';
import { createSettingsRoutes } from '../routes/settingsRoutes.js';
import { authConfigFileContent } from '../testing/authConfigFile.js';
import { AuthService, type KeptScreen } from './AuthService.js';
import { ConfigFileRepository } from './ConfigFileRepository.js';
import { CryptoService } from './CryptoService.js';
import { RuntimeConfigStore } from './RuntimeConfigStore.js';
import { SessionManager } from './SessionManager.js';
import { SettingsService } from './SettingsService.js';

const OLD = 'Old-local-1!';
const NEW = 'New-local-1!';

const CONFIG: Config = {
  server: { port: 4242 },
  pty: { termName: 'xterm-256color', defaultCols: 80, defaultRows: 24, useConpty: false, windowsPowerShellBackend: 'inherit', scrollbackLines: 1000, maxSnapshotBytes: 2097152, shell: 'auto' },
  session: { idleDelayMs: 200 },
  security: { osc52: { allowWrite: true }, cors: { allowedOrigins: [], credentials: true, maxAge: 86400 } },
  auth: { password: OLD, durationMs: 3600000, jwtSecret: 'password-change-secret' },
  fileManager: { maxFileSize: 1048576, maxDirectoryEntries: 10000, blockedExtensions: ['.exe'], blockedPaths: ['.ssh'], cwdCacheTtlMs: 1000 },
  twoFactor: { enabled: false, externalOnly: false, issuer: 'BuilderGate', accountName: 'admin' },
} as Config;

async function withSettings(run: (h: {
  auth: AuthService;
  kept: Array<KeptScreen | undefined>;
  failWrites: () => void;
  patch: (token: string, body: unknown, clientId?: string) => Promise<{ status: number; body: any }>;
}) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-password-change-'));
  const configPath = path.join(dir, 'config.json5');
  fs.writeFileSync(configPath, authConfigFileContent(OLD));
  const crypto = new CryptoService('password-change-test');
  const auth = new AuthService(CONFIG.auth!, crypto);
  const kept: Array<KeptScreen | undefined> = [];
  auth.onLoginsEnded((screen) => kept.push(screen));
  const repository = new ConfigFileRepository(configPath, 'linux');
  const sessionManager = new SessionManager({ pty: CONFIG.pty, session: CONFIG.session }, { platform: 'linux' });
  const settings = new SettingsService({
    runtimeConfigStore: new RuntimeConfigStore(CONFIG, 'linux'),
    configRepository: repository,
    cryptoService: crypto,
    authService: auth,
    getFileService: () => ({ updateConfig: () => undefined } as any),
    sessionManager,
  }, 'linux');
  const app = express();
  app.use(express.json());
  app.use('/api/settings', createAuthMiddleware(auth), createSettingsRoutes(settings));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run({
      auth, kept,
      failWrites: () => { repository.writePreparedResult = () => { throw new Error('disk full'); }; },
      patch: async (token, body, clientId) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/settings`, {
          method: 'PATCH', body: JSON.stringify(body),
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(clientId ? { 'x-client-id': clientId } : {}) },
        });
        return { status: res.status, body: await res.json() };
      },
    });
  } finally {
    server.closeAllConnections();
    server.close();
    sessionManager.stopAllCwdWatching();
    auth.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const change = { auth: { currentPassword: OLD, newPassword: NEW, confirmPassword: NEW } };

test('SEC-BGSTAB-008 AC-1: the save refuses every earlier token and hands the changing screen a new one', async () => {
  await withSettings(async ({ auth, kept, patch }) => {
    const mine = auth.issueToken();
    const otherDevice = auth.issueToken();
    const answer = await patch(mine.token, change, 'my-screen');
    assert.equal(answer.status, 200);
    assert.equal(auth.verifyToken(mine.token).valid, false);
    assert.equal(auth.verifyToken(otherDevice.token).valid, false);
    assert.equal(auth.verifyToken(answer.body.login.token).valid, true);
    assert.equal(answer.body.login.expiresIn, 3600000);
    assert.equal(kept.length, 1);
    assert.equal(kept[0]?.clientId, 'my-screen');
    assert.equal(kept[0]?.from.jti, mine.payload.jti);
  });
});

test('SEC-BGSTAB-008 AC-1: a save that leaves the password alone, is refused, or cannot be written ends no login', async () => {
  await withSettings(async ({ auth, kept, failWrites, patch }) => {
    const mine = auth.issueToken();
    const other = await patch(mine.token, { auth: { refreshGraceSeconds: 60 } });
    assert.equal(other.status, 200);
    assert.equal(other.body.login, undefined);
    assert.equal((await patch(mine.token, { auth: { ...change.auth, currentPassword: 'wrong' } })).status, 400);
    failWrites();
    assert.equal((await patch(mine.token, change)).status, 500);
    assert.equal(auth.verifyToken(mine.token).valid, true);
    assert.equal(kept.length, 0);
  });
});
