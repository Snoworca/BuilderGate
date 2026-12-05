// IR-DEC-007 AC-5..AC-8, DR-DEC-001 AC-13, FR-DEC-001 AC-15: the writer of an MCP export. Fake resolveTarget, mkdir and
// writeFile, so no test touches the filesystem (C-009).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DECISION_EXPORT_DIR, createDecisionExportWriter, type DecisionExportWriter } from './decisionExportWriter.js';
import { DECISION_EXPORT_MAX_BYTES } from './decisionExportHtml.js';

function fakes(resolve: (sessionKey: string, relativePath: string) => string | undefined = (sessionKey, relativePath) => '/work/' + sessionKey + '/' + relativePath) {
  const asked: Array<[string, string]> = [];
  const made: string[] = [];
  const written = new Map<string, string>();
  const writer: DecisionExportWriter = createDecisionExportWriter({
    resolveTarget: async (sessionKey, relativePath) => { asked.push([sessionKey, relativePath]); return resolve(sessionKey, relativePath); },
    mkdir: async (dir) => { made.push(dir); },
    writeFile: async (file, text) => { written.set(file, text); },
  });
  return { writer, asked, made, written };
}

test('IR-DEC-007 AC-5 DR-DEC-001 AC-13 FR-DEC-001 AC-15: the file goes to <session folder>/.buildergate/mcp-docs/<fileName> through the injected check, mkdir and writeFile, and a repeat export overwrites it', async () => {
  const { writer, asked, made, written } = fakes();
  assert.equal(DECISION_EXPORT_DIR, '.buildergate/mcp-docs');
  const first = await writer.write({ sessionKey: 'key-a', fileName: 'DR-0001-login.html', html: '<!doctype html>one' });
  assert.deepEqual(first, { ok: true, path: '/work/key-a/.buildergate/mcp-docs/DR-0001-login.html', relativePath: '.buildergate/mcp-docs/DR-0001-login.html', bytes: 18 });
  assert.deepEqual(asked, [['key-a', '.buildergate/mcp-docs/DR-0001-login.html']], 'the caller session and the relative target are what the write check is asked');
  assert.deepEqual(made, ['/work/key-a/.buildergate/mcp-docs']);
  const second = await writer.write({ sessionKey: 'key-a', fileName: 'DR-0001-login.html', html: '<!doctype html>두 번째' });
  assert.equal(second.ok, true);
  assert.deepEqual([...written], [['/work/key-a/.buildergate/mcp-docs/DR-0001-login.html', '<!doctype html>두 번째']], 'one file, the later text');
  assert.equal((second as { bytes: number }).bytes, Buffer.byteLength('<!doctype html>두 번째', 'utf8'));
  assert.deepEqual(Object.keys(writer), ['write'], 'the writer cannot read a file back');
});

test('IR-DEC-007 AC-6: no live session folder, a target the write check refuses or a check that throws answers DECISION_EXPORT_NO_FOLDER and writes nothing', async () => {
  for (const resolve of [() => undefined, () => { throw new Error('outside the session folder'); }, () => '/srv/elsewhere/file.html', () => '']) {
    const { writer, made, written } = fakes(resolve);
    const refused = await writer.write({ sessionKey: 'gone', fileName: 'DR-0001-login.html', html: 'x' });
    assert.equal(refused.ok, false);
    assert.equal((refused as { code: string }).code, 'DECISION_EXPORT_NO_FOLDER', JSON.stringify(refused));
    assert.equal(typeof (refused as { reason: string }).reason, 'string');
    assert.deepEqual([made, [...written]], [[], []]);
  }
});

test('IR-DEC-007 AC-7: a file name with a path separator, a dot name or no name is refused before the write check is asked', async () => {
  for (const fileName of ['../DR-0001.html', 'a/b.html', 'a\\b.html', '..', '.', '', 'DR-0001\u0000.html']) {
    const { writer, asked, made, written } = fakes();
    const refused = await writer.write({ sessionKey: 'key-a', fileName, html: 'x' });
    assert.equal(refused.ok, false, fileName);
    assert.equal((refused as { code: string }).code, 'DECISION_INVALID', fileName);
    assert.deepEqual([asked, made, [...written]], [[], [], []], fileName);
  }
});

test('IR-DEC-007 AC-8: content up to 5 MiB of UTF-8 is written under the bound of the writer itself, and content above it is refused', async () => {
  assert.equal(DECISION_EXPORT_MAX_BYTES, 5 * 1024 * 1024);
  const { writer, made, written } = fakes();
  const atBound = await writer.write({ sessionKey: 'key-a', fileName: 'big.html', html: 'x'.repeat(DECISION_EXPORT_MAX_BYTES) });
  assert.equal(atBound.ok, true, 'above the 1 MiB of FileService, at the bound of the writer');
  assert.equal(written.size, 1);
  const above = await writer.write({ sessionKey: 'key-a', fileName: 'bigger.html', html: 'x'.repeat(DECISION_EXPORT_MAX_BYTES - 2) + '한' });
  assert.equal(above.ok, false);
  assert.deepEqual([(above as { code: string }).code, (above as { bytes: number }).bytes], ['DECISION_EXPORT_TOO_LARGE', DECISION_EXPORT_MAX_BYTES + 1]);
  assert.equal(written.size, 1, 'nothing more was written');
  assert.equal(made.length, 1);
});
