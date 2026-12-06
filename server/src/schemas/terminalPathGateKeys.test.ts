import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import JSON5 from 'json5';

import { stabilityModesSchema } from './config.schema.js';
import {
  NON_GATE_CONFIG_ENUMS as NON_GATE_ENUMS,
  TERMINAL_PATH_GATE_KEYS as GATE_KEYS,
  type TerminalPathGateKeyName,
} from './terminalPathGateKeys.js';

/**
 * Guards the gate-key inventory in
 * `docs/analysis/2026-09-19.issue21-gate-key-inventory.md` (#21 step 0).
 *
 * The inventory exists because the same table inside issue #21 was written in 2026-08 and
 * four of its claims were false by 2026-09: an override had been changed to the opposite
 * path, a config block the issue said did not exist did, and two gate keys were missing
 * entirely. Nothing failed when that happened, because a document cannot notice that the
 * thing it describes has moved.
 *
 * So this pins what the inventory asserts. It deliberately pins NAMES and DEFAULTS rather
 * than line numbers: this repository's own rule is that line numbers rot within a commit
 * or two, and a guard anchored on them would fail for the wrong reason.
 */

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCHEMA = `${REPO_ROOT}server/src/schemas/config.schema.ts`;
// The tracked baseline. server/config.json5 is gitignored per-machine state: a developer who
// switches their own runtime to the new path would turn this guard red although the repository
// decided nothing (2026-10-19: this checkout runs 'safe-send-enforce' locally). What the
// repository ships is config.json5.example, so that is what a decision has to change.
const OPERATIONAL_CONFIG = `${REPO_ROOT}server/config.json5.example`;

/** Every `z.enum(...).default(...)` the schema declares, as name -> default. */
function declaredEnumDefaults(): Map<string, string> {
  const source = readFileSync(SCHEMA, 'utf8');
  const found = new Map<string, string>();
  const pattern = /(\w+):\s*z\.enum\(\[[^\]]*\]\)\.default\('([^']*)'\)/gu;
  for (const match of source.matchAll(pattern)) {
    found.set(match[1], match[2]);
  }
  return found;
}

test('#21 step 0 — the terminal-path gate keys and their defaults are the inventoried six', () => {
  const signature = 'the gate-key inventory no longer matches the schema';
  const declared = declaredEnumDefaults();

  const source = readFileSync(SCHEMA, 'utf8');
  for (const [key, expected] of GATE_KEYS) {
    if (expected.runtimeResolved) {
      // No zod default by design (MIG-BGSTAB-004 AC-1): the key must stay `.optional()`.
      assert.equal(declared.has(key), false, `${signature}: ${key} gained a zod default`);
      assert.match(source, new RegExp(`${key}:\\s*z\\.enum\\(\\[[^\\]]*\\]\\)\\.optional\\(\\)`, 'u'), `${signature}: ${key} is no longer optional`);
      continue;
    }
    assert.equal(
      declared.get(key),
      expected.schemaDefault,
      `${signature}: ${key} default moved (inventory says '${expected.schemaDefault}')`,
    );
  }
});

test('#21 step 0 — a new schema enum must be triaged as gate or non-gate', () => {
  const signature = 'a config schema enum is in neither the gate list nor the non-gate list';
  const declared = declaredEnumDefaults();

  const untriaged = [...declared.keys()]
    .filter((key) => !GATE_KEYS.has(key as TerminalPathGateKeyName) && !NON_GATE_ENUMS.has(key));

  assert.deepEqual(
    untriaged,
    [],
    `${signature}. Decide whether each selects between the old and new terminal path, then `
    + 'update docs/analysis/2026-09-19.issue21-gate-key-inventory.md and this guard together.',
  );
});

test('#21 step 0 — every gate key still has its inventoried consumption site', () => {
  const signature = 'a gate key lost or moved its consumption site';

  for (const [key, { consumer }] of GATE_KEYS) {
    const source = readFileSync(`${REPO_ROOT}${consumer}`, 'utf8');
    assert.ok(
      source.includes(key),
      `${signature}: ${consumer} no longer mentions ${key}`,
    );
  }
});

test('MIG-BGSTAB-007 AC-3 — the inventory, the schema and the example config carry safe-send-enforce for wsSendMode', () => {
  // Until MIG-BGSTAB-007 this test pinned 'direct', the value measured at 936e0e8c, so that a
  // change would be a decision and not drift. Issue #377 is that decision: the default moved
  // to the new path, and the three places that state it must move together.
  // It reads the tracked config.json5.example (see OPERATIONAL_CONFIG), not a machine's copy.
  const signature = 'server/config.json5.example changed which path wsSendMode selects';
  const config = readFileSync(OPERATIONAL_CONFIG, 'utf8');
  const schemaDefault = stabilityModesSchema.parse(undefined).wsSendMode;

  assert.equal(schemaDefault, 'safe-send-enforce', 'MIG-BGSTAB-007 AC-1: the schema default is not safe-send-enforce');
  assert.equal(GATE_KEYS.get('wsSendMode')?.schemaDefault, schemaDefault, 'the gate-key inventory names another default than the schema');
  // Parsed, not matched as text: the example's own comment spells the default, so a text match
  // still passes after the value itself is set back to "direct".
  const example = JSON5.parse(config) as { stabilityModes?: { wsSendMode?: unknown } };
  assert.equal(example.stabilityModes?.wsSendMode, schemaDefault, signature);
  assert.match(config, /realtime:\s*\{/u, `${signature}: the realtime block is gone`);
});
