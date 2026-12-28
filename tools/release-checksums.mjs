// SEC-BGSTAB-016 (#523): the SHA-256 list of the release files.
//   node tools/release-checksums.mjs write <dir> <target>   build job: hashes its files into <dir>/<target>.sha256
//   node tools/release-checksums.mjs merge <dir>            publish job: checks the files against those lists and writes <dir>/SHA256SUMS
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const releaseFiles = (dir) => readdirSync(dir).filter((name) => /\.(?:zip|tar\.gz|msi)$/.test(name)).sort();

// @req SEC-BGSTAB-016 AC-3
export function writeChecksums(dir, target) {
  const lines = releaseFiles(dir).map((name) => `${sha256(path.join(dir, name))}  ${name}\n`);
  if (lines.length === 0) throw new Error(`no release files in ${dir}`);
  writeFileSync(path.join(dir, `${target}.sha256`), lines.join(''));
}

// @req SEC-BGSTAB-016 AC-3
export function mergeChecksums(dir) {
  const listed = new Map(readdirSync(dir).filter((name) => name.endsWith('.sha256'))
    .flatMap((name) => readFileSync(path.join(dir, name), 'utf8').trim().split('\n'))
    .map((line) => [line.slice(66), line.slice(0, 64)]));
  const names = releaseFiles(dir);
  for (const name of new Set([...names, ...listed.keys()])) {
    if (!listed.has(name)) throw new Error(`no build job listed ${name}`);
    if (!names.includes(name)) throw new Error(`${name} is listed but missing`);
    if (sha256(path.join(dir, name)) !== listed.get(name)) throw new Error(`${name} is not the file the build job made`);
  }
  writeFileSync(path.join(dir, 'SHA256SUMS'), names.map((name) => `${listed.get(name)}  ${name}\n`).join(''));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [command, dir, target] = process.argv.slice(2);
  if (command === 'write' && dir && target) writeChecksums(dir, target);
  else if (command === 'merge' && dir) mergeChecksums(dir);
  else throw new Error('usage: release-checksums.mjs write <dir> <target> | merge <dir>');
}
