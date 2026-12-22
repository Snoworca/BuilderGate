// FR-SBOARD-017: the repository of a folder, its key and its origin without credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWslPathConverter } from '../../utils/wslPathConverter.js';
import { originOf, readRepository, repositoryKey } from './projectRepository.js';

function put(file: string, text: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-project-repo-')));
  try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const HEAD = 'ref: refs/heads/main\n';

test('FR-SBOARD-017 AC-1 AC-2 a checkout, its folders and its worktrees have one key and the name of the main folder', async () => {
  await withDir(async (dir) => {
    const git = path.join(dir, 'app', '.git');
    put(path.join(git, 'HEAD'), HEAD);
    put(path.join(git, 'config'), '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://host.test/team/app.git\n');
    put(path.join(git, 'worktrees', 'tree', 'commondir'), '../..\n');
    put(path.join(dir, 'tree', '.git'), `gitdir: ${path.join(git, 'worktrees', 'tree')}\n`);
    mkdirSync(path.join(dir, 'app', 'src', 'deep'), { recursive: true });
    const found = await Promise.all(['app', 'app/src/deep', 'tree'].map((folder) => readRepository(path.join(dir, folder))));
    for (const repository of found) {
      assert.equal([repository?.key, repository?.name, repository?.rootPath, repository?.remoteUrl].join('|'), `${repositoryKey(git)}|app|${path.join(dir, 'app')}|https://host.test/team/app.git`);
    }
  });
});

test('FR-SBOARD-017 AC-1 AC-2 a submodule is a repository of its own, a hidden bare one is named after its folder', async () => {
  await withDir(async (dir) => {
    put(path.join(dir, 'app', '.git', 'HEAD'), HEAD);
    put(path.join(dir, 'app', '.git', 'modules', 'libs', 'one', 'HEAD'), HEAD);
    put(path.join(dir, 'app', 'libs', 'first', '.git'), 'gitdir: ../../.git/modules/libs/one\n');
    const sub = await readRepository(path.join(dir, 'app', 'libs', 'first'));
    assert.equal(`${sub?.name} ${sub?.rootPath} ${sub?.remoteUrl}`, `first ${path.join(dir, 'app', 'libs', 'first')} null`);
    assert.equal(sub?.key === (await readRepository(path.join(dir, 'app')))?.key, false);
    put(path.join(dir, 'site', '.bare', 'HEAD'), HEAD);
    put(path.join(dir, 'site', '.bare', 'worktrees', 'main', 'commondir'), '../..\n');
    put(path.join(dir, 'site', 'main', '.git'), `gitdir: ${path.join(dir, 'site', '.bare', 'worktrees', 'main')}\n`);
    assert.equal((await readRepository(path.join(dir, 'site', 'main')))?.name, 'site');
    put(path.join(dir, 'tool.git', 'HEAD'), HEAD);
    put(path.join(dir, 'tool.git', 'worktrees', 'main', 'commondir'), '../..\n');
    put(path.join(dir, 'tool-main', '.git'), `gitdir: ${path.join(dir, 'tool.git', 'worktrees', 'main')}\n`);
    assert.equal((await readRepository(path.join(dir, 'tool-main')))?.name, 'tool');
  });
});

test('FR-SBOARD-017 AC-4 a folder outside a repository, a missing one and a broken .git answer nothing', async () => {
  await withDir(async (dir) => {
    mkdirSync(path.join(dir, 'plain'));
    mkdirSync(path.join(dir, 'empty', '.git'), { recursive: true });
    put(path.join(dir, 'broken', '.git'), 'gitdir: /nowhere/at/all\n');
    for (const folder of ['plain', 'gone', 'empty', 'broken']) assert.equal(await readRepository(path.join(dir, folder)).catch(() => null), null, folder);
  });
});

test('FR-SBOARD-017 AC-5 the Windows and WSL spellings of a folder give one key on Windows', async () => {
  const toHostPath = createWslPathConverter({ platform: 'win32', run: async (_file, args) => ({ stdout: `\\\\wsl.localhost\\Ubuntu${args[2].replace(/\//g, '\\')}\n` }) });
  const keyOf = async (written: string) => repositoryKey(await toHostPath(written), 'win32');
  const drive = await keyOf('C:\\Work\\App\\.git');
  for (const same of ['/mnt/c/Work/App/.git', 'c:/work/app/.git', '\\\\?\\C:\\Work\\App\\.git']) assert.equal(await keyOf(same), drive, same);
  const share = await keyOf('/home/me/App/.git');
  for (const same of ['\\\\wsl.localhost\\Ubuntu\\home\\me\\App\\.git', '\\\\wsl$\\Ubuntu\\home\\me\\App\\.git', '\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\me\\App\\.git']) assert.equal(await keyOf(same), share, same);
  assert.equal(repositoryKey('/home/me/App', 'linux') === repositoryKey('/home/me/app', 'linux'), false, 'names differ by case there');
});

test('FR-SBOARD-017 AC-5 the folder a WSL worktree names is read through its host path', async () => {
  await withDir(async (dir) => {
    put(path.join(dir, 'app', '.git', 'HEAD'), HEAD);
    put(path.join(dir, 'app', '.git', 'worktrees', 'tree', 'commondir'), '../..\n');
    put(path.join(dir, 'tree', '.git'), 'gitdir: /wsl/app/.git/worktrees/tree\n');
    const found = await readRepository(path.join(dir, 'tree'), async (written) => written.replace(/^\/wsl/, () => dir));
    assert.equal(found?.key, repositoryKey(path.join(dir, 'app', '.git')));
  });
});

const origin = (url: string) => originOf(`[remote "other"]\n\turl = https://other.test/x\n[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n\turl = ${url}\n[branch "main"]\n\tremote = origin\n`);

test('FR-SBOARD-017 AC-6 the origin loses its user, password, token and query in every form', () => {
  for (const [written, kept] of [
    ['https://host.test/team/app.git', 'https://host.test/team/app.git'],
    ['https://SECRET1:SECRET2@host.test:8443/team/app.git', 'https://host.test:8443/team/app.git'],
    ['https://SECRET1@host.test/team/app.git', 'https://host.test/team/app.git'],
    ['https://SECRET1:SEC@RET2@host.test/app.git', 'https://host.test/app.git'],
    ['https://host.test/app.git?private_token=SECRET1#SECRET2', 'https://host.test/app.git'],
    ['ssh://SECRET1:SECRET2@host.test:22/app.git', 'ssh://host.test:22/app.git'],
    ['git@host.test:team/app.git', 'host.test:team/app.git'],
    ['SECRET1:SECRET2@host.test:team/app.git', 'host.test:team/app.git'],
    ['host.test:team/app.git?token=SECRET1', 'host.test:team/app.git'],
    ['"https://SECRET1@host.test/app.git" ; SECRET2', 'https://host.test/app.git'],
    ['/srv/git/app.git', '/srv/git/app.git'],
    ['C:/repos/app.git', 'C:/repos/app.git'],
  ]) assert.equal(origin(written), kept, written);
});

test('FR-SBOARD-017 AC-8 a # inside quotes belongs to the address, so no credential is left behind', () => {
  for (const [written, kept] of [
    ['"https://user:made up #SECRET@host.test/app.git"', null],
    ['"https://SECRET1@host.test/app.git?token= #SECRET2"', 'https://host.test/app.git'],
    ['"https://SECRET@host.test/app.git" # "note"', 'https://host.test/app.git'],
    ['https://"SECRET1 #SECRET2"@host.test/app.git', null],
    ['"https://SEC\\"RET #1@host.test/app.git"', null],
    ['"https://SECRET@host.test/app.git', null],
    ['https://user:SECRET\\', null],
  ] as const) assert.equal(origin(written), kept, written);
});

test('FR-SBOARD-017 AC-6 an address whose credentials cannot be told apart is not kept at all', () => {
  for (const written of ['https://u:SEC/RET@host.test/app', 'https://u:12/SECRET@host.test/app', 'https://u:1#SECRET@host.test/app', 'https://u:1?SECRET@host.test/app',
    'git@host.test:app.git?token=SECRET@x:y', 'SECRET@host.test/app', 'codecommit::https://u:SECRET@host.test/app', 'ext::tool SECRET', 'https://']) assert.equal(origin(written), null, written);
  assert.equal(originOf('[remote "fork"]\nurl = https://host.test/fork\n'), null);
  assert.equal(originOf(''), null);
});
