// FR-SBOARD-013: a Claude Code hook that prints the mission of the session and its unread report count after a context
// compaction. Like the usage relay, it is a standalone script Claude Code runs: its source lives here and is written into
// each Claude config folder when the user turns the setting on.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { publishStoreAtomically } from '../../utils/atomicStoreWrite.js';

export const CLAUDE_COMPACT_HOOK_FILE = 'buildergate-compact-hook.cjs';

// @req FR-SBOARD-013 AC-4
export function claudeCompactHookSource(): string {
  return `#!/usr/bin/env node
// BuilderGate compact hook (FR-SBOARD-013). After a context compaction it prints what this session is working on.
// It prints nothing outside a BuilderGate agent session. Turn it off in the BuilderGate usage settings to remove it.
const http = require('node:http');

// Both calls together; the rest of the 3 seconds is for starting node.
const LIMIT_MS = 2500;
const { BUILDERGATE_MCP_URL: url, BUILDERGATE_MCP_SESSION_KEY: sessionKey, BUILDERGATE_MCP_TOKEN: token } = process.env;

function call(method, params, signal, connection) {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token };
    if (connection) headers['mcp-session-id'] = connection;
    // No kept-alive socket, so the process ends by itself.
    const request = http.request(url, { method: 'POST', headers, signal, agent: false }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve({ result: JSON.parse(text).result, connection: response.headers['mcp-session-id'] }); } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  });
}

function describe(board) {
  const orUnset = (value) => value || '(not set)';
  const supervisors = board.supervisor ? [board.supervisor] : board.supervisorCandidates || [];
  const progress = board.progress && [board.progress.state, board.progress.summary].filter(Boolean).join(' - ');
  return [
    'BuilderGate: the context was compacted. This session is working on:',
    'Project: ' + orUnset(board.project),
    'Duty: ' + orUnset(board.duty),
    'Goal: ' + orUnset(board.goal),
    'Supervisor: ' + orUnset(supervisors.map((supervisor) => supervisor.alias).join(', ')),
    'Progress: ' + orUnset(progress),
    'Unread reports: ' + board.unreadReports,
    '',
  ].join('\\n');
}

async function main() {
  if (!url || !sessionKey || !token) return;
  const signal = AbortSignal.timeout(LIMIT_MS);
  const { connection } = await call('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'buildergate-compact-hook', version: '1' },
  }, signal);
  const { result } = await call('tools/call', { name: 'buildergate.session.whoami', arguments: {} }, signal, connection);
  const board = result.structuredContent.board;
  if (board) process.stdout.write(describe(board));
}

// A hook that fails would show an error in Claude Code; the session goes on without the reminder.
main().catch(() => {});
`;
}

export interface CompactHookInstallOptions {
  /** Where the settings and the script live, as this server reaches it. */
  configDir: string;
  /** The same folder as Claude Code sees it (a Linux path for WSL), used in the command. */
  commandPath: string;
  /** The node Claude Code should run the hook with. */
  nodeCommand: string;
}

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);

const isOwnHook = (hook: unknown) => isObject(hook) && typeof hook.command === 'string' && hook.command.includes(CLAUDE_COMPACT_HOOK_FILE);

const holdsOwnHook = (group: unknown): group is JsonObject & { hooks: unknown[] } =>
  isObject(group) && Array.isArray(group.hooks) && group.hooks.some(isOwnHook);

// @req FR-SBOARD-013 AC-2
export async function installClaudeCompactHook(options: CompactHookInstallOptions): Promise<void> {
  const settingsPath = path.join(options.configDir, 'settings.json');
  const { settings, hooks, sessionStart } = await readHookSettings(settingsPath);
  // The script is a copy: written each time, so an updated BuilderGate does not leave the old one running.
  await fs.writeFile(path.join(options.configDir, CLAUDE_COMPACT_HOOK_FILE), claudeCompactHookSource(), { mode: 0o755 });
  if (sessionStart.some(holdsOwnHook)) return;
  const command = `${options.nodeCommand} "${options.commandPath.replace(/\/$/u, '')}/${CLAUDE_COMPACT_HOOK_FILE}"`;
  const entry = { matcher: 'compact', hooks: [{ type: 'command', command, timeout: 10 }] };
  await writeSettings(settingsPath, { ...settings, hooks: { ...hooks, SessionStart: [...sessionStart, entry] } });
}

// @req FR-SBOARD-013 AC-3
export async function uninstallClaudeCompactHook(configDir: string): Promise<void> {
  const settingsPath = path.join(configDir, 'settings.json');
  const { settings, hooks, sessionStart } = await readHookSettings(settingsPath);
  if (sessionStart.some(holdsOwnHook)) {
    const { SessionStart: _ours, ...otherEvents } = hooks;
    const { hooks: _hooks, ...otherSettings } = settings;
    const groups = sessionStart.flatMap(withoutOwnHook);
    const nextHooks = groups.length > 0 ? { ...hooks, SessionStart: groups } : otherEvents;
    await writeSettings(settingsPath, Object.keys(nextHooks).length > 0 ? { ...settings, hooks: nextHooks } : otherSettings);
  }
  await fs.rm(path.join(configDir, CLAUDE_COMPACT_HOOK_FILE), { force: true });
}

/** The group without our hook; none when nothing else was in it. */
function withoutOwnHook(group: unknown): unknown[] {
  if (!holdsOwnHook(group)) return [group];
  const rest = group.hooks.filter((hook) => !isOwnHook(hook));
  return rest.length > 0 ? [{ ...group, hooks: rest }] : [];
}

/** The settings are the user's: a file that does not parse or has another shape throws and is never overwritten. */
async function readHookSettings(settingsPath: string): Promise<{ settings: JsonObject; hooks: JsonObject; sessionStart: unknown[] }> {
  const text = await fs.readFile(settingsPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '{}';
    throw error;
  });
  const settings: unknown = JSON.parse(text);
  const hooks = isObject(settings) ? settings.hooks ?? {} : null;
  const sessionStart = isObject(hooks) ? hooks.SessionStart ?? [] : null;
  if (!isObject(settings) || !isObject(hooks) || !Array.isArray(sessionStart)) throw new Error('settings.json has hooks in a form that is not known');
  return { settings, hooks, sessionStart };
}

async function writeSettings(settingsPath: string, settings: JsonObject): Promise<void> {
  const mode = await fs.stat(settingsPath).then((stat) => stat.mode & 0o777, () => 0o600);
  await publishStoreAtomically(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { writeBackup: false, mode });
}
