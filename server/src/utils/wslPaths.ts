// Paths of files in WSL as a Windows server and as the shells in WSL name them.
import path from 'node:path';

/** `\\wsl.localhost\<distro>\home\dev\.claude` → `/home/dev/.claude`; null for a Windows path. */
export function uncToLinuxPath(uncPath: string): string | null {
  const match = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)$/iu.exec(uncPath);
  return match ? match[1].replace(/\\/g, '/') : null;
}

/** `\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude` → `Ubuntu`; null for a Windows path. */
export function wslDistroOf(configDir: string): string | null {
  return /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)/iu.exec(configDir)?.[1] ?? null;
}

/**
 * @req FR-TGS-006 AC-2 FR-MSG-038 AC-1: the path of a Windows server as a WSL session knows it: of its own distribution, which is
 * the one its folder is in, and of a drive. Any other path is told from the session folder, or stays as it is outside of it.
 */
export function pathInWsl(hostPath: string, sessionFolder: string): string {
  const drive = /^([a-z]):[\\/](.*)$/iu.exec(hostPath);
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, '/')}`;
  const linuxPath = uncToLinuxPath(hostPath);
  if (linuxPath !== null && wslDistroOf(hostPath)?.toLowerCase() === wslDistroOf(sessionFolder)?.toLowerCase()) return linuxPath;
  const fromFolder = path.win32.relative(sessionFolder, hostPath);
  return fromFolder.startsWith('..') || path.win32.isAbsolute(fromFolder) ? hostPath : fromFolder.replace(/\\/g, '/');
}
