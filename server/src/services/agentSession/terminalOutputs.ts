// FR-TGS-002 AC-9: which processes write to a terminal, asked of lsof where there is no /proc (macOS). Read-only.
import { execFile } from 'node:child_process';
import { isTerminalFile } from './wslProcesses.js';

/** `lsof -Fpn`: a line p<pid>, then for each of its files f<number> and n<name>. */
export function parseLsofOutputs(text: string): Set<number> {
  const pids = new Set<number>();
  let pid = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && isTerminalFile(line.slice(1))) pids.add(pid);
  }
  return pids;
}

// @req FR-TGS-002 AC-9
/** Of these processes, those whose standard output is a terminal. */
export function pidsOnTerminal(pids: readonly number[]): Promise<ReadonlySet<number>> {
  return new Promise((resolve, reject) => {
    execFile('/usr/sbin/lsof', ['-w', '-n', '-P', '-a', '-d', '1', '-Fpn', '-p', pids.join(',')], { timeout: 5000 }, (error, stdout) => {
      // It ends with 1 also when only some of the processes have ended since.
      if (error && error.code !== 1) reject(error);
      else resolve(parseLsofOutputs(stdout));
    });
  });
}
