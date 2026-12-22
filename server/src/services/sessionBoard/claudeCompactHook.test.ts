import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CLAUDE_COMPACT_HOOK_FILE, claudeCompactHookSource, installClaudeCompactHook, uninstallClaudeCompactHook } from './claudeCompactHook.js';

type Rec = Record<string, any>;

/** A Claude config folder in the temp directory; the real one of this machine is never used. */
function configDir(settings?: unknown) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-compact-hook-'));
  const file = path.join(dir, 'settings.json');
  if (settings !== undefined) writeFileSync(file, typeof settings === 'string' ? settings : JSON.stringify(settings));
  return {
    dir,
    file,
    script: path.join(dir, CLAUDE_COMPACT_HOOK_FILE),
    text: () => readFileSync(file, 'utf8'),
    read: () => JSON.parse(readFileSync(file, 'utf8')) as Rec,
    install: () => installClaudeCompactHook({ configDir: dir, commandPath: '/home/dev/.claude', nodeCommand: 'node' }),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const USER_SETTINGS = {
  model: 'opus',
  statusLine: { type: 'command', command: 'hud' },
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard.sh' }] }],
    SessionStart: [{ matcher: 'compact', hooks: [{ type: 'command', command: 'mine.sh' }] }],
  },
};

test('FR-SBOARD-013 AC-2: installing copies the script and adds one compact entry, keeping other hooks and keys', async () => {
  const c = configDir(USER_SETTINGS);
  try {
    await c.install();
    const settings = c.read();
    assert.equal(readFileSync(c.script, 'utf8') === claudeCompactHookSource(), true);
    assert.equal(settings.hooks.SessionStart.length, 2);
    assert.equal(JSON.stringify(settings.hooks.SessionStart[1]), JSON.stringify({
      matcher: 'compact',
      hooks: [{ type: 'command', command: 'node "/home/dev/.claude/buildergate-compact-hook.cjs"', timeout: 10 }],
    }));
    settings.hooks.SessionStart.pop();
    assert.equal(JSON.stringify(settings), JSON.stringify(USER_SETTINGS), 'the rest is as it was');
  } finally {
    c.done();
  }
});

test('FR-SBOARD-013 AC-2: a folder without settings.json gets one with only the hook', async () => {
  const c = configDir();
  try {
    await c.install();
    assert.equal(Object.keys(c.read()).join(), 'hooks');
    assert.equal(c.read().hooks.SessionStart[0].matcher, 'compact');
  } finally {
    c.done();
  }
});

test('FR-SBOARD-013 AC-2: installing again leaves settings.json untouched', async () => {
  const c = configDir(USER_SETTINGS);
  try {
    await c.install();
    // The user's own formatting would be lost by a rewrite.
    writeFileSync(c.file, JSON.stringify(c.read()));
    const before = c.text();
    const inode = statSync(c.file).ino;
    await c.install();
    assert.equal(c.text() === before, true);
    assert.equal(statSync(c.file).ino, inode, 'the file is not replaced');
  } finally {
    c.done();
  }
});

test('FR-SBOARD-013 AC-2: settings that cannot be read as expected are refused and not overwritten', async () => {
  for (const broken of ['{ not json', '[]', '{"hooks":[]}', '{"hooks":{"SessionStart":{}}}']) {
    const c = configDir(broken);
    try {
      await assert.rejects(c.install());
      assert.equal(c.text(), broken);
      assert.equal(existsSync(c.script), false, 'no script without its entry');
    } finally {
      c.done();
    }
  }
});

test('FR-SBOARD-013 AC-3: uninstalling removes only the BuilderGate entry and script', async () => {
  const c = configDir(USER_SETTINGS);
  try {
    writeFileSync(path.join(c.dir, 'mine.sh'), 'x');
    await c.install();
    await uninstallClaudeCompactHook(c.dir);
    assert.equal(JSON.stringify(c.read()), JSON.stringify(USER_SETTINGS));
    assert.equal(existsSync(c.script), false);
    assert.equal(existsSync(path.join(c.dir, 'mine.sh')), true);
  } finally {
    c.done();
  }
});

test('FR-SBOARD-013 AC-3: a hook the user put into the BuilderGate entry stays; a folder without the hook is not written', async () => {
  const c = configDir({ model: 'opus' });
  try {
    await c.install();
    const settings = c.read();
    settings.hooks.SessionStart[0].hooks.push({ type: 'command', command: 'mine.sh' });
    writeFileSync(c.file, JSON.stringify(settings));
    await uninstallClaudeCompactHook(c.dir);
    assert.equal(JSON.stringify(c.read().hooks.SessionStart), JSON.stringify([{ matcher: 'compact', hooks: [{ type: 'command', command: 'mine.sh' }] }]));
    const before = c.text();
    const inode = statSync(c.file).ino;
    await uninstallClaudeCompactHook(c.dir);
    assert.equal(c.text() === before && statSync(c.file).ino === inode, true);
  } finally {
    c.done();
  }
});

test('FR-SBOARD-013 AC-3: with no hook of the user the settings return to what they were, and a missing file is not made', async () => {
  const c = configDir({ model: 'opus' });
  const empty = configDir();
  try {
    await c.install();
    await uninstallClaudeCompactHook(c.dir);
    assert.equal(JSON.stringify(c.read()), '{"model":"opus"}');
    await uninstallClaudeCompactHook(empty.dir);
    assert.equal(existsSync(empty.file), false);
  } finally {
    c.done();
    empty.done();
  }
});

const BOARD = {
  project: 'session-board', duty: 'implement the hook', goal: 'all AC green',
  supervisor: { sessionKey: 'k-lead', alias: 'lead-1', via: 'stored' },
  progress: { state: 'working', summary: 'writing tests', reportedAt: '2026-12-22T00:00:00.000Z' },
  agentNote: null, unreadReports: 3,
};

/** Stands in for the MCP listener: initialize, then tools/call wrapped the way McpToolService wraps a result. */
async function mcpServer(whoami: Rec, answer: (method: string, res: http.ServerResponse) => boolean = () => false) {
  const seen: Array<{ method: string; tool: string; auth: string; session: string }> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw) as Rec;
      seen.push({ method: body.method, tool: body.params?.name ?? '', auth: String(req.headers.authorization), session: String(req.headers['mcp-session-id'] ?? '') });
      if (answer(body.method, res)) return;
      const result = body.method === 'initialize'
        ? { protocolVersion: body.params.protocolVersion, capabilities: {} }
        : { ...whoami, content: [{ type: 'text', text: JSON.stringify(whoami) }], structuredContent: whoami, isError: whoami.ok === false };
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'mcp-session-id': 'conn-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    seen,
    env: {
      BUILDERGATE_MCP_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      BUILDERGATE_MCP_SESSION_KEY: 'k-worker',
      BUILDERGATE_MCP_TOKEN: 'token-1',
    },
    done: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** Only PATH is passed on: this test may itself run in a session that has the BUILDERGATE_* variables. */
async function runHook(env: Record<string, string>) {
  const c = configDir({});
  try {
    await c.install();
    const started = performance.now(); // the wall clock of WSL is stepped now and then
    const child = spawn(process.execPath, [c.script], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end('{"hook_event_name":"SessionStart","source":"compact"}');
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    return { stdout, stderr, code, ms: Math.round(performance.now() - started) };
  } finally {
    c.done();
  }
}

test('FR-SBOARD-013 AC-4: the hook prints the mission and the unread report count of its session', async () => {
  const mcp = await mcpServer({ ok: true, sessionKey: 'k-worker', board: BOARD });
  try {
    const run = await runHook(mcp.env);
    assert.equal(run.code, 0);
    assert.equal(run.stderr, '');
    for (const line of ['Project: session-board', 'Duty: implement the hook', 'Goal: all AC green', 'Supervisor: lead-1', 'Progress: working - writing tests', 'Unread reports: 3']) {
      assert.equal(run.stdout.split('\n').includes(line), true, line);
    }
    // Claude Code would read an output that starts with a brace as JSON.
    assert.equal(run.stdout.startsWith('BuilderGate'), true);
    assert.equal(mcp.seen.map((call) => call.method).join(), 'initialize,tools/call');
    assert.equal(mcp.seen[1].tool, 'buildergate.session.whoami');
    assert.equal(mcp.seen.every((call) => call.auth === 'Bearer token-1'), true);
    assert.equal(mcp.seen[1].session, 'conn-1');
  } finally {
    await mcp.done();
  }
});

test('FR-SBOARD-013 AC-4: several coordinators are named, and empty fields say so', async () => {
  const mcp = await mcpServer({
    ok: true,
    board: { project: null, duty: null, goal: null, supervisor: null, supervisorCandidates: [{ sessionKey: 'a', alias: 'coord-a' }, { sessionKey: 'b', alias: 'coord-b' }], progress: null, agentNote: null, unreadReports: 0 },
  });
  try {
    const lines = (await runHook(mcp.env)).stdout.split('\n');
    assert.equal(lines.includes('Supervisor: coord-a, coord-b'), true);
    assert.equal(lines.includes('Goal: (not set)'), true);
    assert.equal(lines.includes('Progress: (not set)'), true);
    assert.equal(lines.includes('Unread reports: 0'), true);
  } finally {
    await mcp.done();
  }
});

test('FR-SBOARD-013 AC-4: without the session key, address or token nothing is called or printed', async () => {
  const mcp = await mcpServer({ ok: true, board: BOARD });
  try {
    for (const missing of Object.keys(mcp.env)) {
      const run = await runHook({ ...mcp.env, [missing]: '' });
      assert.equal(`${run.code}|${run.stdout}|${run.stderr}`, '0||', missing);
    }
    assert.equal(mcp.seen.length, 0);
  } finally {
    await mcp.done();
  }
});

test('FR-SBOARD-013 AC-4: a refused, broken, missing or board-less answer prints nothing and exits with 0', async () => {
  const cases: Array<[string, Rec, ((method: string, res: http.ServerResponse) => boolean)?]> = [
    ['the token is refused', {}, (_method, res) => { res.writeHead(401).end('{"error":{"code":-32001}}'); return true; }],
    ['not JSON', {}, (_method, res) => { res.writeHead(200).end('<html>'); return true; }],
    ['cut off', {}, (method, res) => { if (method === 'initialize') return false; res.writeHead(200, { 'content-length': '500' }); res.write('{'); setTimeout(() => res.destroy(), 50); return true; }],
    ['the tool fails', { ok: false, code: 'TARGET_NOT_FOUND' }],
    ['the board is off', { ok: true, board: null }],
  ];
  for (const [name, whoami, answer] of cases) {
    const mcp = await mcpServer(whoami, answer);
    try {
      const run = await runHook(mcp.env);
      assert.equal(`${run.code}|${run.stdout}|${run.stderr}`, '0||', name);
    } finally {
      await mcp.done();
    }
  }
  const gone = await mcpServer({});
  await gone.done();
  const run = await runHook(gone.env);
  assert.equal(`${run.code}|${run.stdout}|${run.stderr}`, '0||', 'nothing listens');
});

test('FR-SBOARD-013 AC-4: a server that does not answer is given up within 3 seconds', async () => {
  const mcp = await mcpServer({}, (method) => method === 'tools/call');
  try {
    const run = await runHook(mcp.env);
    assert.equal(`${run.code}|${run.stdout}|${run.stderr}`, '0||');
    assert.equal(mcp.seen.length, 2);
    assert.equal(run.ms < 3000, true, `${run.ms} ms`);
  } finally {
    await mcp.done();
  }
});

test('FR-SBOARD-013 AC-6: neither the installed files nor the hand-opened tab paths carry a session key or token', async () => {
  const c = configDir({});
  try {
    await c.install();
    const entry = c.read().hooks.SessionStart[0].hooks[0];
    assert.equal(Object.keys(entry).join(), 'type,command,timeout', 'no env in the entry');
  } finally {
    c.done();
  }
  for (const file of ['../SessionManager.ts', '../WorkspaceService.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.equal(/BUILDERGATE_MCP_(?:TOKEN|SESSION_KEY)/u.test(source), false, file);
  }
});
