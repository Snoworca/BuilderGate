import { AUTH_DEFAULTS } from './constants.js';
import type { PTYConfig, WindowsPowerShellBackend } from '../types/config.types.js';
import type { ShellType } from '../types/index.js';

const WINDOWS_SETTINGS_SHELL_OPTIONS: ShellType[] = ['auto', 'powershell', 'wsl', 'bash'];
const NON_WINDOWS_SETTINGS_SHELL_OPTIONS: ShellType[] = ['auto', 'bash'];

export interface PlatformNormalizedPtyConfig {
  useConpty: boolean;
  windowsPowerShellBackend: WindowsPowerShellBackend;
  shell: PTYConfig['shell'];
}

export function getBootstrapPtyDefaults(
  platform: NodeJS.Platform,
): Pick<PTYConfig, 'useConpty' | 'windowsPowerShellBackend' | 'shell'> {
  if (platform === 'win32') {
    return {
      // CON-BGSTAB-002. The platform's NATIVE pseudo-terminal, on every OS.
      //
      // Linux and macOS have had real PTYs for decades and node-pty goes
      // straight to them. Windows had none until ConPTY, which is why winpty
      // exists at all: it is a shim that drives a hidden console window and
      // scrapes it. ConPTY is the Windows member of the same family as the Unix
      // PTY, so "native pseudo-terminal everywhere" means ConPTY here.
      //
      // `useConpty: true` selects it for every shell. `windowsPowerShellBackend`
      // stays `inherit` so PowerShell follows that choice rather than being
      // carved out: an explicit `winpty` here would make a working winpty a
      // precondition for PowerShell on a fresh install, because
      // resolveWindowsPtyBackend then calls assertPowerShellWinptyAvailable(),
      // which spawns PowerShell under winpty and throws CONFIG_ERROR if it
      // cannot. Leaving it inherited also skips that probe entirely.
      useConpty: true,
      windowsPowerShellBackend: 'inherit',
      shell: 'auto',
    };
  }

  return {
    useConpty: false,
    windowsPowerShellBackend: 'inherit',
    shell: 'auto',
  };
}

/**
 * CON-BGSTAB-002 AC-5. What to call the PTY backend in operator-facing output.
 *
 * The startup banner used to be `useConpty ? 'ConPTY' : 'winpty'` — a two-way
 * choice between two WINDOWS backends, printed on every platform. Off Windows
 * `useConpty` is forced false, so the banner said `Global PTY: winpty` on hosts
 * that have no winpty: it is a Windows shim that drives a hidden console and
 * scrapes it, written because Windows had no pseudo-terminal. Unix has had real
 * PTYs for decades and node-pty uses them directly there, so neither Windows
 * name applies.
 *
 * Measured 2026-09-21: a WSL start in this session printed that line, and it was
 * read back as if it described the backend in use.
 */
export function describeGlobalPtyBackend(platform: NodeJS.Platform, useConpty: boolean): string {
  if (platform !== 'win32') {
    // `useConpty` is deliberately ignored rather than asserted false: it names a
    // Windows backend, so it has no say here whatever it happens to hold.
    return 'pty (native)';
  }
  return useConpty ? 'ConPTY' : 'winpty';
}

/**
 * REL-BGSTAB-062. Which ConPTY a Windows session runs on.
 *
 * The inbox ConPTY of Windows 10 (and of Windows 11 before build 22523) consumes the
 * mouse-tracking requests (?1000h, ?1006h) and the alternate-screen switch (?1049h)
 * instead of passing them on, so a full-screen program such as Claude Code never gets
 * the browser terminal to report the wheel (#353, measured on 19045). node-pty's bundled
 * conpty.dll passes them through. `auto` uses it only where the inbox one falls short,
 * and only from Windows 10 2004 (build 19041): earlier builds are out of support and the
 * bundled dll was never run on them. `always` still reaches them.
 */
export type BundledConptyMode = 'auto' | 'always' | 'never';

export const INBOX_CONPTY_FORWARDS_MOUSE_FROM_BUILD = 22523;
export const BUNDLED_CONPTY_AUTO_FROM_BUILD = 19041;

export function shouldUseBundledConpty(
  mode: BundledConptyMode,
  platform: NodeJS.Platform,
  osRelease: string,
): boolean {
  if (platform !== 'win32' || mode === 'never') return false;
  if (mode === 'always') return true;
  const build = Number(osRelease.split('.')[2]);
  return Number.isInteger(build)
    && build >= BUNDLED_CONPTY_AUTO_FROM_BUILD
    && build < INBOX_CONPTY_FORWARDS_MOUSE_FROM_BUILD;
}

export function getSettingsShellOptions(platform: NodeJS.Platform): ShellType[] {
  return platform === 'win32'
    ? [...WINDOWS_SETTINGS_SHELL_OPTIONS, 'zsh', 'sh', 'cmd']
    : [...NON_WINDOWS_SETTINGS_SHELL_OPTIONS, 'zsh', 'sh'];
}

export function isWindowsOnlyShell(shell: PTYConfig['shell']): boolean {
  return shell === 'powershell' || shell === 'wsl' || shell === 'cmd';
}

export function normalizeShellForPlatform(
  shell: PTYConfig['shell'] | undefined,
  platform: NodeJS.Platform,
): PTYConfig['shell'] {
  const resolved = shell ?? 'auto';
  if (platform !== 'win32' && isWindowsOnlyShell(resolved)) {
    return 'auto';
  }
  return resolved;
}

export function normalizePtyConfigForPlatform(
  pty: Partial<Pick<PTYConfig, 'useConpty' | 'windowsPowerShellBackend' | 'shell'>>,
  platform: NodeJS.Platform,
): PlatformNormalizedPtyConfig {
  const defaults = getBootstrapPtyDefaults(platform);

  if (platform !== 'win32') {
    return {
      useConpty: false,
      windowsPowerShellBackend: 'inherit',
      shell: normalizeShellForPlatform(pty.shell, platform),
    };
  }

  return {
    useConpty: pty.useConpty ?? defaults.useConpty,
    windowsPowerShellBackend: pty.windowsPowerShellBackend ?? defaults.windowsPowerShellBackend ?? 'inherit',
    shell: normalizeShellForPlatform(pty.shell, platform),
  };
}

// REL-BGSTAB-037: configs written from the old example hold the former 30-minute default
// verbatim. Every config parse goes through this normalizer, so the value is read as the new
// seven-day default everywhere (startup and every settings re-parse) without rewriting the file.
function migrateLegacyAuthDuration(rawConfig: Record<string, unknown>): void {
  const auth = rawConfig.auth;
  if (typeof auth !== 'object' || auth === null || Array.isArray(auth)) return;
  const section = auth as Record<string, unknown>;
  if (section.durationMs === AUTH_DEFAULTS.LEGACY_SESSION_DURATION_MS) {
    section.durationMs = AUTH_DEFAULTS.SESSION_DURATION_MS;
  }
}

export function normalizeRawConfigForPlatform(
  rawConfig: Record<string, unknown>,
  platform: NodeJS.Platform,
): Record<string, unknown> {
  const normalized = structuredClone(rawConfig);
  migrateLegacyAuthDuration(normalized);
  if (normalized.pty === undefined) {
    normalized.pty = {};
  }

  if (typeof normalized.pty !== 'object' || normalized.pty === null || Array.isArray(normalized.pty)) {
    return normalized;
  }

  const ptySection = normalized.pty as Record<string, unknown>;
  const defaults = getBootstrapPtyDefaults(platform);
  if (ptySection.useConpty === undefined) {
    ptySection.useConpty = defaults.useConpty;
  }
  if (ptySection.windowsPowerShellBackend === undefined) {
    ptySection.windowsPowerShellBackend = defaults.windowsPowerShellBackend;
  }
  if (ptySection.shell === undefined) {
    ptySection.shell = defaults.shell;
  }

  if (platform !== 'win32' && ptySection.useConpty === true) {
    ptySection.useConpty = false;
  }

  if (
    platform !== 'win32'
    && isWindowsPowerShellBackend(ptySection.windowsPowerShellBackend)
    && ptySection.windowsPowerShellBackend !== 'inherit'
  ) {
    ptySection.windowsPowerShellBackend = 'inherit';
  }

  if (platform !== 'win32' && isShellType(ptySection.shell) && isWindowsOnlyShell(ptySection.shell)) {
    ptySection.shell = 'auto';
  }

  return normalized;
}

export function applyBootstrapPtyDefaultsToConfigText(
  configText: string,
  platform: NodeJS.Platform,
): string {
  const defaults = getBootstrapPtyDefaults(platform);
  const replacements = new Map<string, string>([
    ['pty.useConpty', String(defaults.useConpty)],
    ['pty.windowsPowerShellBackend', JSON.stringify(defaults.windowsPowerShellBackend)],
    ['pty.shell', JSON.stringify(defaults.shell)],
  ]);
  const newline = configText.includes('\r\n') ? '\r\n' : '\n';
  const lines = configText.split(/\r?\n/);
  const stack: string[] = [];
  const renderedLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith('}')) {
      const closingCount = (trimmed.match(/}/g) || []).length;
      for (let index = 0; index < closingCount; index += 1) {
        stack.pop();
      }
      renderedLines.push(line);
      continue;
    }

    const objectMatch = line.match(/^(\s*)([A-Za-z0-9_]+):\s*\{\s*(,?\s*(?:\/\/.*)?)?$/);
    if (objectMatch) {
      stack.push(objectMatch[2]);
      renderedLines.push(line);
      continue;
    }

    const valueMatch = line.match(/^(\s*)([A-Za-z0-9_]+):\s*(.+)$/);
    if (!valueMatch) {
      renderedLines.push(line);
      continue;
    }

    const key = valueMatch[2];
    const path = [...stack, key].join('.');
    const replacement = replacements.get(path);
    if (!replacement) {
      renderedLines.push(line);
      continue;
    }

    const suffix = parseJson5ValueSuffix(valueMatch[3]);
    renderedLines.push(`${valueMatch[1]}${key}: ${replacement}${suffix.hasTrailingComma ? ',' : ''}${suffix.comment}`);
  }

  return renderedLines.join(newline);
}

function isWindowsPowerShellBackend(value: unknown): value is WindowsPowerShellBackend {
  return value === 'inherit' || value === 'conpty' || value === 'winpty';
}

function isShellType(value: unknown): value is PTYConfig['shell'] {
  return value === 'auto'
    || value === 'powershell'
    || value === 'wsl'
    || value === 'bash'
    || value === 'zsh'
    || value === 'sh'
    || value === 'cmd';
}

function parseJson5ValueSuffix(rawValue: string): { hasTrailingComma: boolean; comment: string } {
  const commentIndex = findCommentStart(rawValue);
  const valueWithoutComment = commentIndex >= 0 ? rawValue.slice(0, commentIndex) : rawValue;
  const hasTrailingComma = /\s*,\s*$/.test(valueWithoutComment);
  const comment = commentIndex >= 0 ? rawValue.slice(commentIndex) : '';
  return { hasTrailingComma, comment };
}

function findCommentStart(rawValue: string): number {
  let inString = false;
  let quoteChar = '';
  for (let index = 0; index < rawValue.length; index += 1) {
    const char = rawValue[index];
    const nextChar = rawValue[index + 1];

    if (inString) {
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (char === quoteChar) {
        inString = false;
        quoteChar = '';
      }
      continue;
    }

    if (char === '"' || char === '\'') {
      inString = true;
      quoteChar = char;
      continue;
    }

    if (char === '/' && nextChar === '/') {
      return index;
    }
  }

  return -1;
}
