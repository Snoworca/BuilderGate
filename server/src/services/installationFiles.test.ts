// SEC-BGSTAB-007 AC-6 (#506): which files of this installation the HTML view never serves. The
// spellings and links that lead to them are covered over HTTP in routes/htmlViewRoutes.test.ts.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInstallationFileGuard, daemonStateFiles } from './installationFiles.js';

test('SEC-BGSTAB-007 AC-6: the daemon state file is found in both layouts, and where the launcher says it is', () => {
  const root = path.resolve('/srv/buildergate');
  const state = path.join(root, 'runtime', 'buildergate.daemon.json');
  assert.ok(daemonStateFiles(undefined, path.join(root, 'server')).includes(state), 'a checkout and the portable build');
  assert.ok(daemonStateFiles(undefined, root).includes(state), 'the packaged build');
  const named = path.resolve('/var/lib/bg/state.json');
  assert.ok(daemonStateFiles(named, root).includes(named));
  assert.equal(daemonStateFiles('', root).includes(process.cwd()), false, 'an empty variable names no file');
});

test('SEC-BGSTAB-007 AC-6: every config file beside the config is guarded, whatever follows the word config', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bg-installation-files-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'runtime'));
  const guarded = [
    'config.json5', 'config.json5.bak', 'config.win.json5', 'config-win.json5', 'config_win.json5', 'config_win.json5.bak', 'config2.json5',
    'master.key', path.join('runtime', 'buildergate.daemon.json'),
  ];
  const open = ['config.json', 'my-config.html', 'package.json', path.join('runtime', 'page.html')];
  for (const name of [...guarded, ...open]) await fs.writeFile(path.join(dir, name), 'x');
  const isInstallationFile = createInstallationFileGuard({ configPath: path.join(dir, 'config.json5'), folders: [], files: daemonStateFiles(undefined, dir) });
  for (const name of guarded) assert.equal(await isInstallationFile(path.join(dir, name)), true, name);
  for (const name of open) assert.equal(await isInstallationFile(path.join(dir, name)), false, name);
});
