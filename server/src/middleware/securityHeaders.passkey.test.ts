// FR-PASSKEY-001 AC-2: the app's own document must be allowed to call WebAuthn. With
// `publickey-credentials-get=()` the browser refused every passkey sign-in with NotAllowedError
// ("The 'publickey-credentials-get' feature is not enabled in this document") while registration
// still worked, so the login button looked dead.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { createPermissionsPolicyMiddleware } from './securityHeaders.js';

function policy(): Map<string, string> {
  let header = '';
  const res = { setHeader: (name: string, value: string) => { if (name === 'Permissions-Policy') header = value; } } as unknown as Response;
  createPermissionsPolicyMiddleware()({} as Request, res, () => {});
  return new Map(header.split(',').map((entry) => {
    const [feature, allow] = entry.trim().split('=');
    return [feature, allow] as [string, string];
  }));
}

test('FR-PASSKEY-001 AC-2: WebAuthn get and create are allowed for the app origin only', () => {
  const p = policy();
  assert.equal(p.get('publickey-credentials-get'), '(self)');
  assert.equal(p.get('publickey-credentials-create'), '(self)');
});

test('FR-PASSKEY-001 AC-5: the other feature restrictions are unchanged', () => {
  const p = policy();
  for (const feature of ['camera', 'microphone', 'geolocation', 'payment', 'usb', 'display-capture']) {
    assert.equal(p.get(feature), '()', feature);
  }
  assert.equal(p.get('fullscreen'), '(self)');
});
