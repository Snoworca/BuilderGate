import test from 'node:test';
import assert from 'node:assert/strict';
import { pathInWsl } from './wslPaths.js';

const HOME = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app';

test('FR-TGS-006 AC-2 FR-MSG-038 AC-1: a file on a Windows server has the path its WSL session knows', () => {
  assert.equal(pathInWsl(HOME + '\\downloads\\성능 표.pdf', HOME), '/home/dev/app/downloads/성능 표.pdf');
  assert.equal(pathInWsl('\\\\wsl$\\ubuntu\\tmp\\a.txt', HOME), '/tmp/a.txt');
  assert.equal(pathInWsl('D:\\Work\\app\\downloads\\a.txt', 'D:\\Work\\app'), '/mnt/d/Work/app/downloads/a.txt');
  assert.equal(pathInWsl('C:\\inbox\\a.txt', HOME), '/mnt/c/inbox/a.txt');
});

test('FR-TGS-006 AC-2 FR-MSG-038 AC-1: a path WSL has no name for is told from the session folder, or stays as it is outside of it', () => {
  assert.equal(pathInWsl('\\\\nas\\team\\app\\downloads\\a.txt', '\\\\nas\\team\\app'), 'downloads/a.txt');
  for (const outside of ['\\\\nas\\inbox\\a.txt', '\\\\wsl.localhost\\Debian\\home\\dev\\a.txt']) assert.equal(pathInWsl(outside, HOME), outside);
});
