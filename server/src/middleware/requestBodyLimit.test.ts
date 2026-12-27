// SEC-BGSTAB-003 (#503): the JSON parser that runs before the login never inflates a body.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import zlib from 'node:zlib';
import type { Request, Response } from 'express';
import { createJsonBodyParser, respondIfUnsupportedBodyEncoding } from './requestBodyLimit.js';

const BODY = '{"password":"x"}';

/** Runs the parser on a request whose body arrives in the given parts, and waits for late errors. */
async function parse(parts: Buffer[], headers: Record<string, string>): Promise<{ error?: Error & { status?: number }; body: unknown; uncaught: unknown[] }> {
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => { uncaught.push(error); };
  const kept = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', onUncaught);
  try {
    const req = new Readable({ read() {} }) as unknown as Request & Readable;
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json', 'content-length': String(parts.reduce((n, p) => n + p.length, 0)), ...headers };
    const done = new Promise<Error | undefined>((resolve) => {
      createJsonBodyParser(() => 1024)(req, {} as Response, (error?: unknown) => resolve(error as Error | undefined));
    });
    for (const part of parts) {
      req.push(part);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    req.push(null);
    const error = await done;
    await new Promise((resolve) => setTimeout(resolve, 80));
    return { error, body: req.body, uncaught };
  } finally {
    process.off('uncaughtException', onUncaught);
    for (const listener of kept) process.on('uncaughtException', listener);
  }
}

test('SEC-BGSTAB-003 AC-1 AC-2: bytes after a compressed body raise nothing, because it is not inflated', async () => {
  const result = await parse([Buffer.concat([zlib.gzipSync(BODY), Buffer.from([0])]), Buffer.from('AAAA')], { 'content-encoding': 'gzip' });
  assert.deepEqual(result.uncaught, []);
  assert.equal(result.error?.status, 415);
});

test('SEC-BGSTAB-003 AC-1: the refusal is answered with 415, and other errors are left to the caller', async () => {
  const { error } = await parse([zlib.gzipSync(BODY)], { 'content-encoding': 'gzip' });
  const sent: unknown[] = [];
  const res = { status(code: number) { sent.push(code); return this; }, json(body: unknown) { sent.push(body); return this; } } as unknown as Response;
  assert.equal(respondIfUnsupportedBodyEncoding(error, res), true);
  assert.equal(sent[0], 415);
  assert.equal(respondIfUnsupportedBodyEncoding(new Error('other'), res), false);
  assert.equal(sent.length, 2);
});

test('SEC-BGSTAB-003 AC-4: a plain body is parsed as before', async () => {
  const result = await parse([Buffer.from(BODY)], {});
  assert.equal(result.error, undefined);
  assert.deepEqual(result.body, { password: 'x' });
});

test('SEC-BGSTAB-003 AC-3: the installed body-parser has the fix', () => {
  const { version } = createRequire(import.meta.url)('body-parser/package.json') as { version: string };
  const [major, minor, patch] = version.split('.').map(Number);
  assert.ok(major > 1 || minor > 20 || patch >= 9, version);
});
