// FR-USAGE-002 / FR-USAGE-003: Claude Code reports its limits only to the statusline command's
// stdin. The relay sits in front of the user's statusline: it records the limits with the account
// and runs the original statusline with the same input, so the statusline looks the same.
//
// The relay is a standalone script Claude Code runs; its source lives here, in one place, and is
// written into each Claude config folder when collection is turned on.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { UsageReading, UsageSource, UsageWindowKind, UsageWindowReading } from './usageModel.js';

export const CLAUDE_RELAY_FILE = 'buildergate-usage-relay.mjs';
export const CLAUDE_USAGE_FILE = 'buildergate-usage.json';
/** FR-USAGE-002 AC-7: what each Claude session last reported, and when the relay saw the login. */
export const CLAUDE_SESSIONS_FILE = 'buildergate-usage-sessions.json';
/** Holds the statusLine the relay replaced, so it can run it and so turning off can restore it. */
export const CLAUDE_RELAY_STATE_FILE = 'buildergate-statusline.json';
/** FR-USAGE-002 AC-8: when each Claude Code process started, asked once per session and process. */
export const CLAUDE_PROCESSES_FILE = 'buildergate-usage-processes.json';

/** FR-USAGE-002: the script Claude Code runs as its statusline while collection is on. */
export function claudeRelaySource(): string {
  return `#!/usr/bin/env node
// BuilderGate usage relay (FR-USAGE-002). Records Claude Code's rate limits and the account, then
// runs the statusline it replaced with the same input. Turn it off in BuilderGate to restore it.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

// The script's own folder is the Claude config folder it was installed into.
const dir = path.dirname(path.resolve(process.argv[1]));

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function account() {
  const candidates = [
    process.env.CLAUDE_CONFIG_DIR && path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json'),
    path.join(dir, '.claude.json'),
    path.join(homedir(), '.claude.json'),
  ].filter(Boolean);
  const file = candidates.find((candidate) => existsSync(candidate));
  const oauth = file ? readJson(file)?.oauthAccount : null;
  if (!oauth || !oauth.accountUuid) return null;
  const key = createHash('sha256').update('claude\\u0000' + oauth.accountUuid + '\\u0000' + (oauth.organizationUuid || '')).digest('hex').slice(0, 16);
  // The whole address, so the account can be told at a glance (user decision 2026-10-31).
  const email = typeof oauth.emailAddress === 'string' && oauth.emailAddress.includes('@') ? oauth.emailAddress : null;
  return { key, email, plan: oauth.planDisplayName || oauth.organizationType || null };
}

function windowOf(value) {
  if (!value || typeof value.used_percentage !== 'number') return null;
  return { used_percentage: value.used_percentage, resets_at: value.resets_at ?? null };
}

// FR-USAGE-002 AC-6: every Claude session renders its own statusline with the limits of its own
// last API call, so an idle session would roll the record back. Usage only grows within one window
// (one reset time); a later reset time is a new window.
function resetMs(window) {
  const raw = window && window.resets_at;
  if (typeof raw === 'number') return raw < 1e12 ? raw * 1000 : raw;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}

// @req FR-USAGE-002 AC-6: within one window the newest report wins. An idle re-render is not
// recorded (AC-7), so a new value is the session's latest call, and a wrong high value does not
// stay until the window resets (#392).
// @req FR-USAGE-002 AC-6: a report from a process known to run as this account replaces any window
// it has not reached the end of. Two unexpired windows cannot both be one account's (#443).
function mergeWindow(previous, next, now, certain) {
  if (!next) {
    const reset = resetMs(previous);
    return previous && (reset === null || reset > now) ? previous : null;
  }
  if (!previous) return next;
  const before = resetMs(previous);
  const after = resetMs(next);
  if (before === null || after === null) return next;
  if (Math.abs(after - before) <= 5 * 60 * 1000) return next;
  if (certain && after > now) return next;
  return after > before ? next : previous;
}

const SESSION_KEEP_MS = 8 * 24 * 60 * 60 * 1000;
const SESSION_MAX = 200;
/** FR-USAGE-002 AC-8: the logins kept to tell which account a session started under. */
const LOGIN_HISTORY_MAX = 50;

const SESSIONS_FILE = path.join(dir, '${CLAUDE_SESSIONS_FILE}');
const PROCESSES_FILE = path.join(dir, '${CLAUDE_PROCESSES_FILE}');
/** A probe still running after this long is taken as lost, and asked again. */
const PROBE_PENDING_MS = 30 * 1000;

// On Windows a rename fails while another Claude session is renaming onto the same file; try a
// few times, and never leave the temp file behind (the next render records again anyway).
function writeAtomic(file, text) {
  const tmp = file + '.' + process.pid + '.tmp';
  writeFileSync(tmp, text, { mode: 0o600 });
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmp, file);
      return;
    } catch (error) {
      if (attempt >= 4) {
        try { rmSync(tmp, { force: true }); } catch {}
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
}

function readMemory() {
  const stored = readJson(SESSIONS_FILE);
  const valid = stored && stored.version === 1 && stored.sessions;
  const known = (entry) => entry && typeof entry.key === 'string' && entry.key !== 'unknown' && typeof entry.since === 'number';
  // Records written before the history kept only the last login, and an older relay noted an unreadable one.
  const logins = (valid && Array.isArray(stored.logins) ? stored.logins : valid && stored.login ? [stored.login] : []).filter(known);
  return { sessions: valid ? stored.sessions : {}, login: logins.length > 0 ? logins[logins.length - 1] : null, logins };
}

function saveMemory(memory) {
  try { writeAtomic(SESSIONS_FILE, JSON.stringify({ version: 1, login: memory.login, logins: memory.logins, sessions: memory.sessions })); } catch {}
}

/** Stores what this session reported. Called only once the report is settled (recorded or skipped). */
function rememberSession(memory, sessionId, signature, now) {
  memory.sessions[sessionId] = { signature, at: now };
  memory.sessions = Object.fromEntries(Object.entries(memory.sessions)
    .filter(([, entry]) => entry && now - entry.at < SESSION_KEEP_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, SESSION_MAX));
  saveMemory(memory);
}

// @req FR-USAGE-002 AC-7: the time the relay first saw the account logged in now. A switch back
// and forth starts it again, so sessions begun under the other account count as older.
// A login that cannot be read is not a login: it does not start a new period (FR-USAGE-002 AC-8).
// The relay sees a switch only at the next render, so a session seen for the first time then, and
// started after the previous login, dates the switch back to its own start.
function noteLogin(memory, key, now, firstSeenStart) {
  if (key === 'unknown' || (memory.login && memory.login.key === key)) return false;
  // Before the first login the relay sees, no other account is known: every session counts as that one.
  const previous = memory.login ? memory.login.since : null;
  const since = previous === null ? 0
    : firstSeenStart !== null && firstSeenStart > previous && firstSeenStart < now ? firstSeenStart : now;
  memory.login = { key, since };
  memory.logins = [...memory.logins, memory.login].slice(-LOGIN_HISTORY_MAX);
  return true;
}

// @req FR-USAGE-002 AC-8: whether a weekly window can be this account's: 'match', 'mismatch', or
// 'none' when the record has no unexpired weekly window to compare with. The weekly reset time is
// fixed until it passes and differs between accounts; the five-hour window is rolling.
function weeklyFit(entry, sevenDay, now) {
  const before = resetMs(entry && entry.seven_day);
  const after = resetMs(sevenDay);
  if (!sevenDay || before === null || before <= now || after === null) return 'none';
  return Math.abs(after - before) <= 5 * 60 * 1000 ? 'match' : 'mismatch';
}

// @req FR-USAGE-002 AC-8: a resumed conversation, /clear or a late-noticed switch can make the start
// point at the wrong login. When the weekly window shows the guess is wrong, the one other account
// whose window it is takes the numbers, else the account logged in now if its window does not refuse them.
function correctedOwner(guess, current, accounts, sevenDay, now) {
  if (weeklyFit(accounts[guess], sevenDay, now) !== 'mismatch') return guess;
  const others = Object.keys(accounts).filter((key) => key !== guess && weeklyFit(accounts[key], sevenDay, now) === 'match');
  if (others.length === 1) return others[0];
  if (current !== guess && current !== 'unknown' && weeklyFit(accounts[current], sevenDay, now) !== 'mismatch') return current;
  return guess;
}

// @req FR-USAGE-002 AC-8: the account logged in when the session started. A running Claude Code
// keeps calling as the account it started with, so a later login does not move its numbers.
// Null when the session started before the first login the relay saw.
function accountAtStart(memory, started) {
  let key = null;
  for (const login of memory.logins) {
    if (login.since - CLOCK_SLACK_MS <= started) key = login.key;
  }
  return key;
}

// @req FR-USAGE-002 AC-8: a running Claude Code calls as the account it started with, and the
// transcript's creation is not that start: a resumed conversation keeps an old file, and /clear
// makes a new one in an old process (#443). Claude Code names its process in CLAUDE_PID. Asking the
// system takes seconds on Windows and Claude Code stops a statusline that a newer render overtakes,
// so a detached probe asks once per session and process.
// Returns null without CLAUDE_PID, 'pending' while the probe runs, else the start (null if unknown).
function claudeProcessStart(sessionId, now) {
  const pid = Number(process.env.CLAUDE_PID);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const id = pid + ':' + sessionId;
  const known = readProcesses();
  const entry = known[id];
  if (entry && typeof entry.started === 'number') return entry.started;
  if (entry && entry.started === null && entry.done) return null;
  if (process.env.BUILDERGATE_RELAY_TEST_PROCESS_START) {
    const started = processStartedAt(pid);
    saveProcess(id, { started, done: true, at: now });
    return started;
  }
  if (entry && entry.pending && now - entry.pending < PROBE_PENDING_MS) return 'pending';
  saveProcess(id, { started: null, pending: now, at: now });
  try {
    spawn(process.execPath, [path.resolve(process.argv[1]), '--probe', String(pid), id], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    saveProcess(id, { started: null, done: true, at: now });
    return null;
  }
  return 'pending';
}

function probe(pid, id) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof id !== 'string') return;
  saveProcess(id, { started: processStartedAt(pid), done: true, at: Date.now() });
}

function processStartedAt(pid) {
  const injected = process.env.BUILDERGATE_RELAY_TEST_PROCESS_START;
  if (injected) return Number.isFinite(Number(injected)) ? Number(injected) : null;
  const quiet = { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    if (process.platform === 'win32') {
      // By its full path: this runs in the folder of the agent, where Windows would look for the name first.
      const out = execFileSync(path.join(process.env.SystemRoot || 'C:\\\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
        '([DateTimeOffset](Get-Process -Id ' + pid + ' -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()'], quiet);
      return finiteOrNull(Number(out.trim()));
    }
    if (process.platform === 'linux') {
      // Field 22 of /proc/<pid>/stat is the start in clock ticks after boot (USER_HZ, 100 on Linux).
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
      const boot = Number((/^btime (\\d+)$/m.exec(readFileSync('/proc/stat', 'utf8')) || [])[1]);
      return finiteOrNull(boot * 1000 + ticks * 10);
    }
    return finiteOrNull(Date.parse(execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], quiet).trim()));
  } catch {
    return null;
  }
}

function finiteOrNull(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

function readProcesses() {
  const stored = readJson(PROCESSES_FILE);
  return stored && stored.version === 1 && stored.processes ? stored.processes : {};
}

function saveProcess(id, entry) {
  const now = Date.now();
  const processes = Object.fromEntries(Object.entries({ ...readProcesses(), [id]: entry })
    .filter(([, value]) => value && now - value.at < SESSION_KEEP_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, SESSION_MAX));
  try { writeAtomic(PROCESSES_FILE, JSON.stringify({ version: 1, processes })); } catch {}
}

/** When the session began: its transcript's creation. Null when that cannot be told. */
function sessionStart(input) {
  const file = typeof input.transcript_path === 'string' ? input.transcript_path : null;
  let stat;
  try { stat = file ? statSync(file, { throwIfNoEntry: false }) : undefined; } catch { stat = undefined; }
  return stat && stat.birthtimeMs > 0 ? stat.birthtimeMs : null;
}

// File times come from a coarser clock than Date.now(), so a transcript made right after the login
// was noted can look a little older than it.
const CLOCK_SLACK_MS = 50;

function record(input) {
  const limits = input && input.rate_limits;
  const fiveHour = windowOf(limits && limits.five_hour);
  const sevenDay = windowOf(limits && limits.seven_day);
  const sessionId = input && typeof input.session_id === 'string' ? input.session_id : null;
  if (!fiveHour && !sevenDay && !sessionId) return;
  const who = account();
  const key = who ? who.key : 'unknown';
  const now = Date.now();
  const memory = sessionId ? readMemory() : null;
  const processStart = sessionId ? claudeProcessStart(sessionId, now) : null;
  const started = sessionId ? sessionStart(input) : null;
  const firstSeen = memory ? !memory.sessions[sessionId] : false;
  const loginMoved = memory ? noteLogin(memory, key, now, firstSeen ? started : null) : false;
  if (!fiveHour && !sevenDay) {
    // @req FR-USAGE-002 AC-7: a new session renders before its first call. Remembered with no
    // numbers, its first call counts as news; the render also marks the login it runs under.
    if (!memory.sessions[sessionId]) rememberSession(memory, sessionId, null, now);
    else if (loginMoved) saveMemory(memory);
    return;
  }
  const file = path.join(dir, '${CLAUDE_USAGE_FILE}');
  const current = readJson(file);
  const data = current && current.version === 1 && current.accounts ? current : { version: 1, accounts: {} };
  // FR-USAGE-002 AC-7: a re-render with the numbers this session already reported is not news. Only
  // a change means the session has just made a call.
  const signature = JSON.stringify([fiveHour, sevenDay]);
  let owner = key;
  let certain = false;
  if (sessionId) {
    const seen = memory.sessions[sessionId];
    if (seen && seen.signature === signature) {
      rememberSession(memory, sessionId, signature, now);
      return;
    }
    // @req FR-USAGE-002 AC-8: the report waits, unremembered, until its process's start is known.
    if (processStart === 'pending') return;
    // @req FR-USAGE-002 AC-8: a session with a known start belongs to the login of that moment. One
    // that started before the first login seen, or whose start cannot be told and is seen for the
    // first time, is written only while the account logged in now has no record (AC-7).
    const begun = typeof processStart === 'number' ? processStart : started;
    const atStart = begun === null ? null : accountAtStart(memory, begun);
    if (atStart) owner = atStart;
    else if ((begun !== null || !seen) && data.accounts[key]) owner = null;
    if (!owner) {
      rememberSession(memory, sessionId, signature, now);
      return;
    }
    // @req FR-USAGE-002 AC-8: a process that started under the login of now runs as that account;
    // the weekly reset of a record cannot overrule it, as an earlier misplaced report may hold it.
    certain = typeof processStart === 'number' && owner === key;
    if (!certain) owner = correctedOwner(owner, key, data.accounts, sevenDay, now);
  }
  const previous = data.accounts[owner] || {};
  // @req FR-USAGE-002 AC-8: another account's record keeps its own address and plan.
  const self = owner === key;
  data.accounts[owner] = {
    email: self ? (who ? who.email : null) : previous.email ?? null,
    plan: self ? (who ? who.plan : null) : previous.plan ?? null,
    observedAt: new Date(now).toISOString(),
    five_hour: mergeWindow(previous.five_hour, fiveHour, now, certain),
    seven_day: mergeWindow(previous.seven_day, sevenDay, now, certain),
  };
  writeAtomic(file, JSON.stringify(data, null, 2));
  // Only now is the report recorded; a failed write leaves the session free to report it again.
  if (sessionId) rememberSession(memory, sessionId, signature, now);
}

// Claude Code runs commands on Windows in Git Bash, so the original statusline does too. The bash
// first on PATH there is often WSL's (System32\\bash.exe), so Git Bash is found next to git.
function gitBash() {
  const candidates = [process.env.CLAUDE_CODE_GIT_BASH_PATH];
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    if (entry && existsSync(path.join(entry, 'git.exe'))) candidates.push(path.join(entry, '..', 'bin', 'bash.exe'));
  }
  candidates.push('C:\\\\Program Files\\\\Git\\\\bin\\\\bash.exe', 'C:\\\\Program Files (x86)\\\\Git\\\\bin\\\\bash.exe');
  return candidates.find((candidate) => candidate && existsSync(candidate)) || null;
}

function runOriginal(input) {
  const state = readJson(path.join(dir, '${CLAUDE_RELAY_STATE_FILE}'));
  const command = state && state.original && typeof state.original.command === 'string' ? state.original.command : null;
  if (!command) process.exit(0);
  const bash = process.platform === 'win32' ? gitBash() : null;
  const options = { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true };
  const child = bash ? spawn(bash, ['-c', command], options) : spawn(command, { ...options, shell: true });
  child.on('error', () => process.exit(0));
  child.on('exit', (code) => process.exit(code ?? 0));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
}

// Last, so the probe finds every constant above already set.
const chunks = [];
if (process.argv[2] === '--probe') {
  probe(Number(process.argv[3]), process.argv[4]);
} else {
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', () => {
    const input = Buffer.concat(chunks);
    try { record(JSON.parse(input.toString('utf8'))); } catch {}
    runOriginal(input);
  });
}
`;
}

export interface ClaudeConfigRef {
  configDir: string;
  source: UsageSource;
}

/** FR-USAGE-001/004: the relay's records as readings. */
export async function readClaudeUsage(dirs: readonly ClaudeConfigRef[]): Promise<UsageReading[]> {
  const readings: UsageReading[] = [];
  for (const ref of dirs) {
    const data = await readJsonFile(path.join(ref.configDir, CLAUDE_USAGE_FILE));
    const current = await loggedInKey(ref.configDir);
    const accounts = asRecord(asRecord(data)?.accounts);
    if (!accounts) continue;
    for (const [key, value] of Object.entries(accounts)) {
      const entry = asRecord(value);
      const observedAt = Date.parse(String(entry?.observedAt ?? ''));
      if (!entry || !Number.isFinite(observedAt)) continue;
      const windows: Partial<Record<UsageWindowKind, UsageWindowReading>> = {};
      const five = toWindow(entry.five_hour);
      const week = toWindow(entry.seven_day);
      if (five) windows.fiveHour = five;
      if (week) windows.weekly = week;
      readings.push({
        agent: 'claude',
        accountKey: key === 'unknown' ? null : key,
        email: typeof entry.email === 'string' ? entry.email : null,
        plan: typeof entry.plan === 'string' ? entry.plan : null,
        source: ref.source,
        observedAt,
        windows,
        loggedOut: current !== null && key !== current,
      });
    }
  }
  return readings;
}

/**
 * FR-USAGE-002 AC-5: the key of the account the folder is logged in to now, hashed as the relay
 * does. Claude Code keeps .claude.json in a custom config folder, or beside the default ~/.claude.
 */
async function loggedInKey(configDir: string): Promise<string | null> {
  const candidates = [path.join(configDir, '.claude.json')];
  if (path.basename(configDir) === '.claude') candidates.push(path.join(path.dirname(configDir), '.claude.json'));
  for (const file of candidates) {
    const text = await fs.readFile(file, 'utf8').catch(() => null);
    if (text === null) continue;
    const oauth = asRecord(asRecord(parseJson(text))?.oauthAccount);
    // The relay's own test, so both sides agree on every odd value.
    if (!oauth?.accountUuid) return null;
    return createHash('sha256').update(`claude\u0000${String(oauth.accountUuid)}\u0000${String(oauth.organizationUuid || '')}`).digest('hex').slice(0, 16);
  }
  return null;
}

/** A damaged .claude.json says nothing about the login; it is not an error of the usage read. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export interface InstallOptions {
  /** Where the settings, the relay and its records live, as this server reaches it. */
  configDir: string;
  /** The same folder as Claude Code sees it (a Linux path for WSL), used in the command. */
  commandPath: string;
  /** The node Claude Code should run the relay with. */
  nodeCommand: string;
}

const isRelayCommand = (command: unknown) => typeof command === 'string' && command.includes(CLAUDE_RELAY_FILE);

/** FR-USAGE-003 AC-1/AC-3. */
export async function installClaudeRelay(options: InstallOptions): Promise<void> {
  const settingsPath = path.join(options.configDir, 'settings.json');
  const settings = (await readJsonFile(settingsPath, { missing: {} })) as Record<string, unknown>;
  const current = asRecord(settings.statusLine);
  if (!isRelayCommand(current?.command)) {
    await writeJsonAtomic(path.join(options.configDir, CLAUDE_RELAY_STATE_FILE), { version: 1, original: current ?? null });
  }
  await fs.writeFile(path.join(options.configDir, CLAUDE_RELAY_FILE), claudeRelaySource(), { mode: 0o755 });
  const command = `${options.nodeCommand} "${options.commandPath.replace(/\/$/u, '')}/${CLAUDE_RELAY_FILE}"`;
  const base = isRelayCommand(current?.command) ? current : (current ?? {});
  settings.statusLine = { ...base, type: 'command', command };
  await writeJsonAtomic(settingsPath, settings);
  await removeStaleRelayTemps(options.configDir);
}

/** A temp file younger than this may belong to a relay writing right now. */
const STALE_TEMP_MS = 60_000;

/** @req FR-USAGE-002 AC-7: temp files earlier relays left when a rename failed. */
async function removeStaleRelayTemps(configDir: string): Promise<void> {
  const ours = (name: string) => name.endsWith('.tmp') && [CLAUDE_USAGE_FILE, CLAUDE_SESSIONS_FILE, CLAUDE_PROCESSES_FILE].some((base) => name.startsWith(`${base}.`));
  const names = await fs.readdir(configDir).catch(() => [] as string[]);
  const now = Date.now();
  await Promise.all(names.filter(ours).map(async (name) => {
    const file = path.join(configDir, name);
    const stat = await fs.stat(file).catch(() => null);
    if (stat && now - stat.mtimeMs > STALE_TEMP_MS) await fs.rm(file, { force: true });
  }));
}

/** FR-USAGE-003 AC-2. */
export async function uninstallClaudeRelay(configDir: string): Promise<void> {
  const settingsPath = path.join(configDir, 'settings.json');
  const statePath = path.join(configDir, CLAUDE_RELAY_STATE_FILE);
  const state = asRecord(await readJsonFile(statePath));
  const settings = (await readJsonFile(settingsPath, { missing: {} })) as Record<string, unknown>;
  if (isRelayCommand(asRecord(settings.statusLine)?.command)) {
    const original = asRecord(state?.original);
    if (original) settings.statusLine = original;
    else delete settings.statusLine;
    await writeJsonAtomic(settingsPath, settings);
  }
  await fs.rm(path.join(configDir, CLAUDE_RELAY_FILE), { force: true });
  await fs.rm(statePath, { force: true });
  // With collection off, the last record would only show as a stale bar.
  await fs.rm(path.join(configDir, CLAUDE_USAGE_FILE), { force: true });
  await fs.rm(path.join(configDir, CLAUDE_PROCESSES_FILE), { force: true });
}

/** FR-USAGE-003 AC-4: installed, or turned on but replaced since. */
export async function relayStatus(configDir: string): Promise<{ installed: boolean; drifted: boolean }> {
  const settings = asRecord(await readJsonFile(path.join(configDir, 'settings.json')));
  const installed = isRelayCommand(asRecord(settings?.statusLine)?.command);
  const stateExists = await fs.stat(path.join(configDir, CLAUDE_RELAY_STATE_FILE)).then(() => true, () => false);
  return { installed, drifted: !installed && stateExists };
}

function toWindow(value: unknown): UsageWindowReading | null {
  const window = asRecord(value);
  if (!window || typeof window.used_percentage !== 'number') return null;
  const raw = window.resets_at;
  const resetsAt = typeof raw === 'number' ? (raw > 1e12 ? raw : raw * 1000) : typeof raw === 'string' ? Date.parse(raw) : NaN;
  return { usedPercent: window.used_percentage, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null };
}

async function readJsonFile(file: string, options: { missing?: unknown } = {}): Promise<unknown> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return options.missing ?? null;
    throw error;
  }
  // A settings file that will not parse is the user's; it is never overwritten.
  return JSON.parse(text);
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
