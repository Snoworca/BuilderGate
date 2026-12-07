// FR-GIT-024: what the submodule job reads from git's output.
// Run: cwd=server/, npx tsx --test src/services/git/gitSubmodules.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSubmoduleSetting, submoduleFailure } from './gitSubmodules.js';

// @req FR-GIT-024 AC-3
test('FR-GIT-024 AC-3: the update setting of each submodule, by name, from git config --null output', () => {
  const out = 'submodule.libs/one.update\nnone\0submodule.a.b.update\ncheckout\0submodule.x.path\nx\0core.bare\nfalse\0';
  assert.deepEqual([...parseSubmoduleSetting(out, 'update')], [['libs/one', 'none'], ['a.b', 'checkout']]);
  assert.deepEqual([...parseSubmoduleSetting('', 'update')], []);
  assert.deepEqual([...parseSubmoduleSetting('submodule.n.update\0', 'update')], [['n', '']], 'a key without a value');
});

// @req FR-GIT-024 AC-4, FR-GIT-024 AC-6, FR-GIT-024 AC-8
test('FR-GIT-024 AC-4, AC-6, AC-8: why a submodule failed, from git message', () => {
  assert.deepEqual(submoduleFailure("fatal: Fetched in submodule path 'one', but it did not contain 98b46f9f. Direct fetching of that commit failed.\n"), { reason: 'SUBMODULE_COMMIT_MISSING' });
  assert.deepEqual(submoduleFailure('fatal: remote error: upload-pack: not our ref 98b46f9f2c83ce9b589f98ee5f6e54f6c39a224f\n'), { reason: 'SUBMODULE_COMMIT_MISSING' });
  assert.deepEqual(submoduleFailure('error: The following untracked working tree files would be overwritten by checkout:\n\tgen.txt\n\tsub/x.txt\nPlease move or remove them before you switch branches.\nAborting\n'), { reason: 'WOULD_OVERWRITE', files: ['gen.txt', 'sub/x.txt'] });
  assert.deepEqual(submoduleFailure("fatal: could not read Username for 'https://example.com': terminal prompts disabled\n"), { reason: 'REMOTE_AUTH_FAILED' });
  assert.deepEqual(submoduleFailure("fatal: transport 'file' not allowed\n"), { reason: 'GIT_FAILED' });
});
