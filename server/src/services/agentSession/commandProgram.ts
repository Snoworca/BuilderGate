// FR-TGS-002 AC-3: the program that a command line starts, for an agent no pattern of ours knows. Not a shell parser: it
// serves to compare what was started in a tab with what is in front there.
import { exeName, type ProcessInfo } from './agentSessionResolver.js';

export const SHELLS: ReadonlySet<string> = new Set(['bash', 'zsh', 'sh', 'dash', 'ash', 'fish', 'ksh', 'csh', 'tcsh', 'nu', 'login', 'pwsh', 'powershell', 'cmd']);
/** They run the program that their arguments name. */
export const RUNNERS: ReadonlySet<string> = new Set([...SHELLS, 'node', 'bun', 'deno', 'npm', 'npx', 'python', 'python3']);
const PREFIXES: ReadonlySet<string> = new Set([...RUNNERS, 'env', 'exec', 'command', 'run', 'dlx', 'uvx', 'wsl', '&']);

const PARTS = /(?:"[^"]*"|'[^']*'|[^&|;"'])+/g;
const WORDS = /(?:"[^"]*"|'[^']*'|[^\s"'])+/g;

/** The package counts for a file in it: its files are called index.js or run.js. */
function nameOfWord(word: string): string {
  const file = word.replace(/["']/g, '').replace(/\\/g, '/');
  const inPackage = /.*\/node_modules\/(?:@[^/]+\/)?([^/]+)\/|^node_modules\/(?:@[^/]+\/)?([^/]+)\//.exec(file);
  const name = inPackage?.[1] ?? inPackage?.[2] ?? exeName(file.replace(/(?<=[^/])@[^/]*$/, ''));
  return name.toLowerCase().replace(/\.(?:[cm]?js|ts|py|sh|ps1)$/, '').replace(/(?<=.)-(?:cli|code|ai)$/, '');
}

const programOfPart = (part: string): string | null =>
  (part.match(WORDS) ?? []).filter((word) => !word.startsWith('-') && !/^\w+=/.test(word)).map(nameOfWord).find((name) => name !== '' && !PREFIXES.has(name)) ?? null;

// @req FR-TGS-002 AC-3
/** The program that a line starts last; null when that is only a shell. */
export const programOf = (commandLine: string): string | null =>
  (commandLine.match(PARTS) ?? []).map(programOfPart).filter((name) => name !== null).at(-1) ?? null;

/** Whether a process is this program, also as a script that a runner runs. A name among its other arguments does not count. */
export function runsProgram({ name, commandLine = '' }: ProcessInfo, program: string): boolean {
  const wanted = nameOfWord(program);
  if (PREFIXES.has(wanted)) return false;
  return nameOfWord(name) === wanted || programOfPart(commandLine) === wanted;
}
