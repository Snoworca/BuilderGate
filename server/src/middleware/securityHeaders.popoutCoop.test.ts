// FR-UIDS-028 AC-11: a separate window that passes through a certificate warning page must stay tied to the
// main tab. With `Cross-Origin-Opener-Policy: same-origin` on every response the browser cut the opener's
// handle as soon as the separate window showed the warning page, and the window stayed empty after proceeding.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { createSecurityHeadersMiddleware } from './securityHeaders.js';

function headersFor(path: string): Map<string, string> {
  const headers = new Map<string, string>();
  const res = {
    setHeader: (name: string, value: string) => { headers.set(name.toLowerCase(), String(value)); },
    removeHeader: (name: string) => { headers.delete(name.toLowerCase()); },
    getHeader: (name: string) => headers.get(name.toLowerCase()),
  } as unknown as Response;
  let nextCalls = 0;
  createSecurityHeadersMiddleware()({ path, url: path, method: 'GET' } as Request, res, () => { nextCalls += 1; });
  assert.equal(nextCalls, 1);
  return headers;
}

// @req FR-UIDS-028 AC-11
test('FR-UIDS-028 AC-11: the app document keeps popups it opens: COOP same-origin-allow-popups', () => {
  assert.equal(headersFor('/').get('cross-origin-opener-policy'), 'same-origin-allow-popups');
  assert.equal(headersFor('/index.html').get('cross-origin-opener-policy'), 'same-origin-allow-popups');
  assert.equal(headersFor('/api/sessions').get('cross-origin-opener-policy'), 'same-origin-allow-popups');
});

// @req FR-UIDS-028 AC-11
test('FR-UIDS-028 AC-11: the pop-out page carries no COOP, so a warning page before it does not cut the opener', () => {
  const headers = headersFor('/popout.html');
  assert.equal(headers.has('cross-origin-opener-policy'), false);
  assert.ok(headers.has('content-security-policy'), 'the other security headers stay');
  assert.equal(headers.get('x-frame-options'), 'DENY');
});

// @req FR-UIDS-028 AC-11
test('FR-UIDS-028 AC-11: only the exact pop-out page path is exempt', () => {
  for (const path of ['/popout.html.bak', '/x/popout.html', '/popout']) {
    assert.equal(headersFor(path).get('cross-origin-opener-policy'), 'same-origin-allow-popups', path);
  }
});
