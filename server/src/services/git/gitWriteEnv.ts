/**
 * The environment and fixed options of a git write.
 *
 * - The environment is the one a terminal session gets: the server's own variables are left
 *   behind by the same rule as SessionManager (the host agent's identity, NODE_ENV, PORT,
 *   BuilderGate's own), so hooks run as they would from a shell. The rule is copied rather than
 *   imported, because SessionManager loads the whole server; gitWriteEnv.parity.test.ts keeps
 *   the two equal.
 * - git never asks for credentials: no terminal prompt, no GCM window, and GIT_ASKPASS and
 *   SSH_ASKPASS set to empty strings. Removed instead, git would run core.askPass or
 *   SSH_ASKPASS (git 2.45, measured).
 * - ssh: the command git would really use for the repository (GIT_SSH_COMMAND, core.sshCommand,
 *   GIT_SSH, then ssh) gets the option that keeps it from asking and goes in GIT_SSH_COMMAND.
 *   A command of an unknown kind is left as it is; the time limit and abort are the last line.
 *
 * @req SEC-GIT-002 AC-4
 * @req SEC-GIT-002 AC-6
 * @req SEC-GIT-002 AC-7
 * @req REL-GIT-001 AC-4
 */
import { isServerOnlyBuilderGateEnv } from '../../utils/constants.js';

/** Before the subcommand of every write. No --no-optional-locks: a write takes the locks it needs. */
export const WRITE_GIT_OPTIONS: readonly string[] = [
  '-c', 'core.quotepath=off',
  '-c', 'color.ui=never',
  '-c', 'core.fsmonitor=false',
  '-c', 'diff.external=',
  // A user's submodule.recurse=true would make a checkout change the submodules too (git 2.45, measured).
  '-c', 'submodule.recurse=false',
  // An HTTP transfer slower than 1000 bytes/s for 60 s ends git by itself.
  '-c', 'http.lowSpeedLimit=1000',
  '-c', 'http.lowSpeedTime=60',
];

export const NO_PROMPT_ENV: Readonly<Record<'GIT_TERMINAL_PROMPT' | 'GCM_INTERACTIVE' | 'GIT_ASKPASS' | 'SSH_ASKPASS', string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
};

// SessionManager: HOST_AGENT_ENV_PREFIX, HOST_AGENT_ENV_NAMES, HOST_AGENT_ENV_KEPT_NAMES (SEC-MCP-003)
// and SERVER_RUNTIME_ENV_NAMES (FR-MCP-030).
const HOST_AGENT_ENV_PREFIX = 'CLAUDE';
const HOST_AGENT_ENV_NAMES: readonly string[] = ['AI_AGENT'];
const HOST_AGENT_ENV_KEPT_NAMES: readonly string[] = ['CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'];
const SERVER_RUNTIME_ENV_NAMES: readonly string[] = ['NODE_ENV', 'PORT'];

/** A copy of the environment as a terminal session gets it (SessionManager.buildShellEnv's base). */
export function terminalLikeEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key.startsWith(HOST_AGENT_ENV_PREFIX) && !HOST_AGENT_ENV_KEPT_NAMES.includes(key)) continue;
    if (HOST_AGENT_ENV_NAMES.includes(key)) continue;
    if (SERVER_RUNTIME_ENV_NAMES.includes(key.toUpperCase()) || isServerOnlyBuilderGateEnv(key)) continue;
    env[key] = value;
  }
  return env;
}

export type SshKind = 'openssh' | 'plink' | 'unknown';

/** The program of a shell command: its first word, quotes removed. */
function programOf(command: string): string {
  const s = command.trimStart();
  const quote = s[0] === '"' || s[0] === "'" ? s[0] : '';
  if (quote) {
    const end = s.indexOf(quote, 1);
    return end < 0 ? s.slice(1) : s.slice(1, end);
  }
  return s.split(/\s/, 1)[0];
}

/** By the program's name, as git itself tells ssh variants apart. */
export function sshKind(command: string): SshKind {
  const name = (programOf(command).split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '');
  if (name === 'ssh') return 'openssh';
  if (name === 'plink' || name === 'tortoiseplink') return 'plink';
  return 'unknown';
}

/** The user's command and keys stay; only the option that keeps it from asking is added. */
export function noPromptSshCommand(command: string): string {
  const kind = sshKind(command);
  if (kind === 'openssh') return command + ' -o BatchMode=yes';
  if (kind === 'plink') return command + ' -batch';
  return command;
}

const shellQuote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

export function effectiveSshCommand(sources: { envCommand?: string; configCommand?: string; envSsh?: string }): string {
  if (sources.envCommand !== undefined) return sources.envCommand;
  if (sources.configCommand !== undefined) return sources.configCommand;
  // GIT_SSH names a program that git runs without a shell; GIT_SSH_COMMAND goes through one.
  if (sources.envSsh !== undefined) return shellQuote(sources.envSsh);
  return 'ssh';
}

/** Removes the user (and password or token) part of every URL. */
export function redactCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"]+@/gi, '$1');
}
