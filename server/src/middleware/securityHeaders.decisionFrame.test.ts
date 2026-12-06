// SEC-DEC-004 AC-3 AC-9: a srcdoc frame keeps the policy of the page that holds it, so the app policy must let the fixed
// height script of a decision HTML background run, or the frame never reports its height in the app.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { createSecurityHeadersMiddleware } from './securityHeaders.js';
import { DECISION_HTML_FRAME_SCRIPT_CSP_SOURCE } from '../services/decision/decisionHtmlFrame.js';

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

// @req SEC-DEC-004 AC-3 AC-9
test('SEC-DEC-004 AC-3 AC-9: the app policy admits the hash of the frame height script and nothing more inline', () => {
  const sources = scriptSrc();
  assert.ok(sources.includes("'self'"), sources.join(' '));
  assert.ok(sources.includes(DECISION_HTML_FRAME_SCRIPT_CSP_SOURCE), sources.join(' '));
  assert.equal(sources.includes("'unsafe-inline'"), false, 'no inline script beside the hash');
});
