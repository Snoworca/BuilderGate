// SEC-DEC-004 AC-3 AC-4: the decision HTML background is loaded from its own frame route, which carries its own policy,
// so the app policy admits no inline script at all: neither 'unsafe-inline' nor the hash of the frame height script.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { createSecurityHeadersMiddleware } from './securityHeaders.js';

function scriptSrc(): string[] {
  const headers = new Map<string, string>();
  const res = {
    setHeader: (name: string, value: string) => { headers.set(name.toLowerCase(), String(value)); },
    removeHeader: (name: string) => { headers.delete(name.toLowerCase()); },
    getHeader: (name: string) => headers.get(name.toLowerCase()),
  } as unknown as Response;
  createSecurityHeadersMiddleware()({} as Request, res, () => {});
  const policy = headers.get('content-security-policy') ?? '';
  const directive = policy.split(';').map((part) => part.trim()).find((part) => part.startsWith('script-src ')) ?? '';
  return directive.split(/\s+/).slice(1);
}

// @req SEC-DEC-004 AC-3 AC-4
test('SEC-DEC-004 AC-3 AC-4: the app policy runs only its own script files: no unsafe-inline, hash or nonce', () => {
  assert.deepEqual(scriptSrc(), ["'self'"]);
});
