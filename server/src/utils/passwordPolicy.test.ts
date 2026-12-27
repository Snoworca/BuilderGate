// SEC-BGSTAB-004 AC-7 (#504)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PASSWORD_MIN_LENGTH, validatePasswordPolicy } from './passwordPolicy.js';

test('SEC-BGSTAB-004 AC-7: a new password needs 8 characters, in the server and in the form', () => {
  assert.equal(validatePasswordPolicy('Abcdef1').valid, false);
  assert.equal(validatePasswordPolicy('Abcdef12').valid, true);
  const form = readFileSync(new URL('../../../frontend/src/utils/passwordPolicy.ts', import.meta.url), 'utf8');
  assert.equal(Number(/PASSWORD_MIN_LENGTH = (\d+)/.exec(form)?.[1]), PASSWORD_MIN_LENGTH);
});
