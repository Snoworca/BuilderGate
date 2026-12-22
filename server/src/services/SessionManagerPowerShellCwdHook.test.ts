import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SessionManager } from './SessionManager.js';

const onWindows = process.platform === 'win32';

function bootstrapArgs(cwdFile: string): string[] {
  return (SessionManager.prototype as unknown as { buildPowerShellArgs(file: string): string[] }).buildPowerShellArgs.call({}, cwdFile);
}

function bootstrapScript(args: string[]): string {
  return Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
}

function runPowerShell(script: string): void {
  execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    cwd: os.tmpdir(),
    stdio: 'ignore',
    timeout: 30_000,
    windowsHide: true,
  });
}

function withCwdFile(run: (cwdFile: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-ps-cwd-hook-'));
  try {
    run(path.join(dir, 'cwd.txt'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('FR-AITUI-014 AC-11: the PowerShell bootstrap does not write the cwd file before a prompt is shown', { skip: !onWindows && 'needs powershell.exe' }, () => {
  withCwdFile((cwdFile) => {
    runPowerShell(bootstrapScript(bootstrapArgs(cwdFile)));
    assert.equal(existsSync(cwdFile), false, 'only the prompt writes the cwd file, so the first prompt is one change of that file');
  });
});

test('FR-AITUI-014 AC-11: the PowerShell prompt still writes the working directory to the cwd file', { skip: !onWindows && 'needs powershell.exe' }, () => {
  withCwdFile((cwdFile) => {
    runPowerShell(`${bootstrapScript(bootstrapArgs(cwdFile))}; prompt | Out-Null`);
    assert.equal(readFileSync(cwdFile, 'utf8'), os.tmpdir().replace(/[\\/]+$/, ''));
  });
});

test('FR-AITUI-014 AC-11: the PowerShell bootstrap keeps the interactive shell open', () => {
  const args = bootstrapArgs(path.join(os.tmpdir(), 'cwd.txt'));
  assert.ok(args.includes('-NoExit'));
  assert.ok(bootstrapScript(args).includes('function Global:prompt'));
});
