import './i18nTestSetup.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  EditableSettingsKey,
  EditableSettingsValues,
  FieldCapability,
} from '../../src/types/settings.ts';
import type { SecretPatchDraft } from '../../src/components/Settings/settingsDraftHelpers.ts';
import {
  WAVE6_RESOURCE_LIMIT_GROUPS,
  buildSettingsPatch,
  buildWave6ResourceLimitsPatch,
  setResourceLimitValue,
  useConptyFromTerminalBackend,
  validateSessionSaveDraft,
  validateSessionRolesDraft,
  validateWave6ResourceLimitDraft,
} from '../../src/components/Settings/settingsDraftHelpers.ts';

const availableImmediate = {
  applyScope: 'immediate',
  available: true,
  writeOnly: false,
} satisfies FieldCapability;

const availableNewSessions = {
  applyScope: 'new_sessions',
  available: true,
  writeOnly: false,
} satisfies FieldCapability;

const unavailable = {
  applyScope: 'immediate',
  available: false,
  writeOnly: false,
  reason: 'reserved',
} satisfies FieldCapability;

test('builds minimal nested resourceLimits patch for changed Wave6 leaves', () => {
  const initial = createEditableValues();
  const draft = structuredClone(initial);
  const capabilities = createCapabilities();

  draft.resourceLimits.headless.pendingOutputMaxBytes = 2_000_000;
  draft.resourceLimits.clientWs.inputBackpressureBytes = 3_000_000;

  assert.deepEqual(buildWave6ResourceLimitsPatch(initial, draft, capabilities), {
    headless: {
      pendingOutputMaxBytes: 2_000_000,
    },
    clientWs: {
      inputBackpressureBytes: 3_000_000,
    },
  });
});

test('does not emit unchanged, unavailable, telemetry, stability mode, or reserved leaves', () => {
  const initial = createEditableValues();
  const draft = structuredClone(initial);
  const capabilities = createCapabilities();
  capabilities['resourceLimits.clientWs.inputBackpressureBytes'] = unavailable;

  draft.resourceLimits.clientWs.inputBackpressureBytes = 3_000_000;
  // sampleIntervalMs is a retired leaf, so it is no longer in the draft type;
  // set it reflectively to prove the patch builder still ignores it.
  Reflect.set(draft.resourceLimits.telemetry, 'sampleIntervalMs', 10_000);
  draft.resourceLimits.terminal.visibleOutputQueueMaxBytes = 9_000_000;
  draft.stabilityModes.frontendRuntimeResidency = 'bounded';

  assert.equal(WAVE6_RESOURCE_LIMIT_GROUPS.some((group) =>
    group.fields.some((field) => (field.key as string) === 'resourceLimits.telemetry.sampleIntervalMs')
  ), false);
  assert.equal(WAVE6_RESOURCE_LIMIT_GROUPS.some((group) =>
    group.fields.some((field) => (field.key as string) === 'resourceLimits.terminal.visibleOutputQueueMaxBytes')
  ), false);
  assert.deepEqual(buildWave6ResourceLimitsPatch(initial, draft, capabilities), undefined);
});

test('validates local numeric capability constraints without clamping values', () => {
  const draft = createEditableValues();
  const capabilities = createCapabilities();

  setResourceLimitValue(draft, 'resourceLimits.headless.pendingOutputMaxBytes', Number.NaN);
  setResourceLimitValue(draft, 'resourceLimits.snapshots.maxEntries', 0);
  setResourceLimitValue(draft, 'resourceLimits.workspaceRuntime.maxLiveWorkspaces', 11);

  const errors = validateWave6ResourceLimitDraft(draft, capabilities);

  // FR-UIDS-003: the message names the field, the rule it breaks and the value it holds now.
  assert.ok(errors.includes('헤드리스 대기 출력 크기: 정수를 입력하세요. 지금 값은 비어 있습니다.'), errors.join('\n'));
  assert.ok(errors.includes('스냅샷 최대 개수: 1개 이상이어야 합니다. 지금 값은 0개입니다.'), errors.join('\n'));
  assert.ok(errors.includes('동시에 유지할 Workspace 수: 10개 이하여야 합니다. 지금 값은 11개입니다.'), errors.join('\n'));
  assert.equal(draft.resourceLimits.snapshots.maxEntries, 0);
});

test('validates select values against capability options', () => {
  const draft = createEditableValues();
  const capabilities = createCapabilities();

  setResourceLimitValue(draft, 'resourceLimits.terminal.hiddenOutputPolicy', 'drop-hidden');

  const errors = validateWave6ResourceLimitDraft(draft, capabilities);

  assert.ok(errors.includes('숨긴 세션 출력 처리 방식: 목록에 있는 값만 고를 수 있습니다. 지금 값은 drop-hidden입니다.'), errors.join('\n'));
});

function createCapabilities(): Record<EditableSettingsKey, FieldCapability> {
  const capabilities = {} as Record<EditableSettingsKey, FieldCapability>;
  for (const key of ALL_KEYS) {
    capabilities[key] = key.startsWith('resourceLimits.headless.')
      ? availableNewSessions
      : availableImmediate;
  }
  capabilities['resourceLimits.terminal.hiddenOutputPolicy'] = {
    ...availableImmediate,
    options: ['write-hidden', 'snapshot-restore', 'debug-tail'],
  };
  capabilities['resourceLimits.headless.pendingOutputMaxBytes'] = {
    ...availableNewSessions,
    constraints: { min: 1024, max: 268435456, step: 1, unit: 'bytes' },
  };
  capabilities['resourceLimits.snapshots.maxEntries'] = {
    ...availableImmediate,
    constraints: { min: 1, max: 1024, step: 1, unit: 'count' },
  };
  capabilities['resourceLimits.workspaceRuntime.maxLiveWorkspaces'] = {
    ...availableImmediate,
    constraints: { min: 1, max: 10, step: 1, unit: 'count' },
  };
  return capabilities;
}

/**
 * Issue #117. The global PTY backend control and the PowerShell override are
 * parent and child on one axis, and the Settings page now shows both as selects
 * in the same vocabulary. These two pin the boundary the redesign must not
 * blur, from BOTH sides rather than once in whichever direction the change
 * happened to move.
 *
 * The rejected idea was to let the PowerShell select drive `useConpty`. That
 * turns a PowerShell-scoped override into a global switch, so choosing conpty
 * for PowerShell would silently move cmd and bash too — the opposite of why the
 * override exists. It was added (a224f6e3, step18) because
 * `PowerShell/PSReadLine on ConPTY` corrupted the screen on rapid Enter, and its
 * entire purpose is to carve PowerShell OUT of the global choice.
 */
test('#117 changing the global backend leaves the PowerShell override alone', () => {
  const initial = createEditableValues();
  const draft = structuredClone(initial);
  const capabilities = createCapabilities();

  draft.pty.useConpty = useConptyFromTerminalBackend('conpty');

  const patch = buildSettingsPatch(initial, draft, noSecrets(), capabilities);

  assert.equal(patch.pty?.useConpty, true);
  assert.ok(
    !('windowsPowerShellBackend' in (patch.pty ?? {})),
    `the global control must not write the PowerShell override; got ${JSON.stringify(patch.pty)}`,
  );
});

test('#117 changing the PowerShell override leaves the global backend alone', () => {
  const initial = createEditableValues();
  const draft = structuredClone(initial);
  const capabilities = createCapabilities();

  draft.pty.windowsPowerShellBackend = 'winpty';

  const patch = buildSettingsPatch(initial, draft, noSecrets(), capabilities);

  assert.equal(patch.pty?.windowsPowerShellBackend, 'winpty');
  assert.ok(
    !('useConpty' in (patch.pty ?? {})),
    `the PowerShell override must not write the global switch; got ${JSON.stringify(patch.pty)}`,
  );
});

/** No password change; the patch builder still requires the full shape. */
function noSecrets(): SecretPatchDraft {
  return { currentPassword: '', newPassword: '', confirmPassword: '' };
}

function createEditableValues(): EditableSettingsValues {
  return {
    auth: { durationMs: 1_800_000, localhostNoAuth: false, refreshGraceSeconds: 180 },
    twoFactor: {
      enabled: false,
      externalOnly: false,
      issuer: 'BuilderGate',
      accountName: 'admin',
    },
    security: {
      cors: {
        allowedOrigins: [],
        credentials: true,
        maxAge: 86_400,
      },
    },
    pty: {
      termName: 'xterm-256color',
      defaultCols: 80,
      defaultRows: 24,
      useConpty: false,
      windowsPowerShellBackend: 'inherit',
      shell: 'auto',
    },
    session: {
      idleDelayMs: 2_000,
      autoSave: { enabled: true, intervalMinutes: 5 },
      snapshotRetention: 10,
    },
    sessionRoles: { approvalTimeoutSeconds: 60, replacedLead: 'regular' },
    memory: { enabled: true },
    fileManager: {
      maxFileSize: 10_485_760,
      maxDirectoryEntries: 1_000,
      blockedExtensions: [],
      blockedPaths: [],
      cwdCacheTtlMs: 30_000,
      gitQuickTimeoutMs: 10_000,
      gitTimeoutMs: 20_000,
    },
    resourceLimits: {
      headless: {
        pendingOutputMaxBytes: 1_048_576,
        pendingOutputMaxChunks: 1024,
        writeLagWarnMs: 250,
        writeBatchMaxBytes: 65_536,
        overflowPolicy: 'degrade-headless',
      },
      ws: {
        serverBufferedHighWaterBytes: 1_048_576,
        serverBufferedHardLimitBytes: 8_388_608,
        perClientOutputQueueMaxBytes: 4_194_304,
        perClientControlQueueMaxBytes: 262_144,
        outputCoalesceWindowMs: 16,
      },
      clientWs: {
        inputBackpressureBytes: 524_288,
        hardReconnectBytes: 4_194_304,
      },
      terminal: {
        visibleOutputQueueMaxBytes: 1_048_576,
        visibleOutputMaxChunks: 1024,
        visibleFlushBudgetBytes: 65_536,
        visibleFlushFrameBudgetMs: 7,
        hiddenOutputPolicy: 'write-hidden',
        hiddenOutputTailBytes: 262_144,
        inputQueueMaxBytes: 65_536,
        inputQueueMaxCount: 512,
        inputQueueTtlMs: 5_000,
        transportOutboxMaxBytes: 65_536,
        transportOutboxTtlMs: 5_000,
        scrollbackLines: 10_000,
        checkpointMaxBytes: 1_048_576,
        checkpointMaxChunks: 512,
        checkpointChunkBytes: 65_536,
      },
      snapshots: {
        perSnapshotMaxChars: 1_000_000,
        totalStorageBudgetChars: 20_000_000,
        maxEntries: 50,
        tombstoneTtlMs: 300_000,
      },
      workspaceRuntime: {
        maxLiveWorkspaces: 2,
        maxLiveTerminals: 8,
        hiddenRuntimeTtlMs: 300_000,
      },
      telemetry: {
        // Retired leaf kept in the fixture so the helpers are exercised against
        // a config that still carries it on disk.
        ...{ sampleIntervalMs: 30_000 },
        recentEventLimit: 200,
      },
    },
    stabilityModes: {
      headlessQueueMode: 'observe',
      wsSendMode: 'direct',
      frontendRuntimeResidency: 'legacy',
    },
  };
}

const ALL_KEYS: EditableSettingsKey[] = [
  'auth.password',
  'auth.durationMs',
  'auth.localhostNoAuth',
  'auth.refreshGraceSeconds',
  'twoFactor.externalOnly',
  'twoFactor.enabled',
  'twoFactor.issuer',
  'twoFactor.accountName',
  'security.cors.allowedOrigins',
  'security.cors.credentials',
  'security.cors.maxAge',
  'pty.termName',
  'pty.defaultCols',
  'pty.defaultRows',
  'pty.useConpty',
  'pty.windowsPowerShellBackend',
  'pty.shell',
  'session.idleDelayMs',
  'session.autoSave.enabled',
  'session.autoSave.intervalMinutes',
  'session.snapshotRetention',
  'fileManager.maxFileSize',
  'fileManager.maxDirectoryEntries',
  'fileManager.blockedExtensions',
  'fileManager.blockedPaths',
  'fileManager.cwdCacheTtlMs',
  'fileManager.gitQuickTimeoutMs',
  'fileManager.gitTimeoutMs',
  'resourceLimits.headless.pendingOutputMaxBytes',
  'resourceLimits.headless.pendingOutputMaxChunks',
  'resourceLimits.headless.writeLagWarnMs',
  'resourceLimits.headless.writeBatchMaxBytes',
  'resourceLimits.headless.overflowPolicy',
  'resourceLimits.ws.serverBufferedHighWaterBytes',
  'resourceLimits.ws.serverBufferedHardLimitBytes',
  'resourceLimits.ws.perClientOutputQueueMaxBytes',
  'resourceLimits.ws.perClientControlQueueMaxBytes',
  'resourceLimits.ws.outputCoalesceWindowMs',
  'resourceLimits.clientWs.inputBackpressureBytes',
  'resourceLimits.clientWs.hardReconnectBytes',
  'resourceLimits.terminal.visibleOutputQueueMaxBytes',
  'resourceLimits.terminal.visibleOutputMaxChunks',
  'resourceLimits.terminal.visibleFlushBudgetBytes',
  'resourceLimits.terminal.hiddenOutputPolicy',
  'resourceLimits.terminal.hiddenOutputTailBytes',
  'resourceLimits.terminal.inputQueueMaxBytes',
  'resourceLimits.terminal.inputQueueTtlMs',
  'resourceLimits.terminal.transportOutboxMaxBytes',
  'resourceLimits.terminal.transportOutboxTtlMs',
  'resourceLimits.terminal.scrollbackLines',
  'resourceLimits.snapshots.perSnapshotMaxChars',
  'resourceLimits.snapshots.totalStorageBudgetChars',
  'resourceLimits.snapshots.maxEntries',
  'resourceLimits.snapshots.tombstoneTtlMs',
  'resourceLimits.workspaceRuntime.maxLiveWorkspaces',
  'resourceLimits.workspaceRuntime.maxLiveTerminals',
  'resourceLimits.workspaceRuntime.hiddenRuntimeTtlMs',
  'resourceLimits.telemetry.sampleIntervalMs' as EditableSettingsKey,
  'resourceLimits.telemetry.recentEventLimit',
  'stabilityModes.headlessQueueMode',
  'stabilityModes.wsSendMode',
  'stabilityModes.frontendRuntimeResidency',
];

test('FR-AITUI-019 AC-3: a changed auto save switch, interval or retention goes into the session patch', () => {
  const initial = createEditableValues();
  const draft = structuredClone(initial);
  assert.equal(buildSettingsPatch(initial, draft, emptySecretsForSessionSave(), createCapabilities()).session, undefined);
  draft.session.autoSave.intervalMinutes = 15;
  draft.session.snapshotRetention = 3;
  assert.deepEqual(buildSettingsPatch(initial, draft, emptySecretsForSessionSave(), createCapabilities()).session, {
    autoSave: { intervalMinutes: 15 },
    snapshotRetention: 3,
  });
  draft.session.autoSave.enabled = false;
  draft.session.idleDelayMs = 300;
  assert.deepEqual(buildSettingsPatch(initial, draft, emptySecretsForSessionSave(), createCapabilities()).session, {
    idleDelayMs: 300,
    autoSave: { enabled: false, intervalMinutes: 15 },
    snapshotRetention: 3,
  });
});

test('FR-AITUI-019 AC-2: the page names an interval under 5 or over 1440 minutes and a retention outside 1..100 before saving', () => {
  const draft = createEditableValues();
  assert.deepEqual(validateSessionSaveDraft(draft), {});
  draft.session.autoSave.intervalMinutes = 4;
  draft.session.snapshotRetention = 0;
  const problems = validateSessionSaveDraft(draft);
  assert.match(problems.interval ?? '', /5/);
  assert.match(problems.retention ?? '', /1/);
  draft.session.autoSave.intervalMinutes = 1441;
  draft.session.snapshotRetention = 101;
  assert.ok(validateSessionSaveDraft(draft).interval);
  assert.ok(validateSessionSaveDraft(draft).retention);
  draft.session.autoSave.intervalMinutes = 7.5;
  assert.ok(validateSessionSaveDraft(draft).interval, 'whole minutes only');
});

function emptySecretsForSessionSave(): SecretPatchDraft {
  return { currentPassword: '', newPassword: '', confirmPassword: '' } as SecretPatchDraft;
}

test('FR-BGSTAB-034 AC-5: switching localhost login without a password goes into the auth patch alone', () => {
  const initial = createEditableValues();
  const draft = structuredClone(initial);
  assert.equal(buildSettingsPatch(initial, draft, noSecrets(), createCapabilities()).auth, undefined);
  draft.auth.localhostNoAuth = true;
  assert.deepEqual(buildSettingsPatch(initial, draft, noSecrets(), createCapabilities()).auth, { localhostNoAuth: true });
});

test('REL-BGSTAB-045 AC-4: a changed refresh grace goes into the auth patch alone', () => {
  const initial = createEditableValues();
  const draft = structuredClone(initial);
  draft.auth.refreshGraceSeconds = 300;
  assert.deepEqual(buildSettingsPatch(initial, draft, noSecrets(), createCapabilities()).auth, { refreshGraceSeconds: 300 });
});

// @req FR-MEM-023 AC-8
test('FR-MEM-023 AC-8: memory.enabled goes into the patch only when it changed, and a server without memory gets none', () => {
  const initial = createEditableValues();
  const draft = structuredClone(initial);
  assert.equal(buildSettingsPatch(initial, draft, noSecrets(), createCapabilities()).memory, undefined);
  draft.memory!.enabled = false;
  assert.deepEqual(buildSettingsPatch(initial, draft, noSecrets(), createCapabilities()).memory, { enabled: false });
  const older = createEditableValues();
  delete older.memory;
  assert.equal(buildSettingsPatch(older, structuredClone(older), noSecrets(), createCapabilities()).memory, undefined);
});

const sessionRolesCapabilities = () => ({
  ...createCapabilities(),
  'sessionRoles.approvalTimeoutSeconds': { ...availableImmediate, constraints: { min: 15, max: 600, step: 1 } },
  'sessionRoles.replacedLead': { ...availableImmediate, options: ['regular', 'coordinator'] },
}) as Record<EditableSettingsKey, FieldCapability>;

// @req FR-MEM-011 AC-1
test('FR-MEM-011 AC-1: a changed approval wait or replaced-lead role goes into the sessionRoles patch, and only what changed', () => {
  const initial = createEditableValues();
  const draft = structuredClone(initial);
  assert.equal(buildSettingsPatch(initial, draft, noSecrets(), sessionRolesCapabilities()).sessionRoles, undefined);
  draft.sessionRoles.approvalTimeoutSeconds = 120;
  assert.deepEqual(buildSettingsPatch(initial, draft, noSecrets(), sessionRolesCapabilities()).sessionRoles, { approvalTimeoutSeconds: 120 });
  draft.sessionRoles.replacedLead = 'coordinator';
  assert.deepEqual(buildSettingsPatch(initial, draft, noSecrets(), sessionRolesCapabilities()).sessionRoles, {
    approvalTimeoutSeconds: 120,
    replacedLead: 'coordinator',
  });
});

// @req FR-MEM-011 AC-3
test('FR-MEM-011 AC-3: the page names a wait outside 15..600 whole seconds before saving', () => {
  const draft = createEditableValues();
  for (const ok of [15, 60, 600]) {
    draft.sessionRoles.approvalTimeoutSeconds = ok;
    assert.deepEqual(validateSessionRolesDraft(draft, sessionRolesCapabilities()), {}, String(ok));
  }
  draft.sessionRoles.approvalTimeoutSeconds = 14;
  assert.match(validateSessionRolesDraft(draft, sessionRolesCapabilities()).approvalTimeout ?? '', /15/);
  draft.sessionRoles.approvalTimeoutSeconds = 601;
  assert.match(validateSessionRolesDraft(draft, sessionRolesCapabilities()).approvalTimeout ?? '', /600/);
  draft.sessionRoles.approvalTimeoutSeconds = 30.5;
  assert.match(validateSessionRolesDraft(draft, sessionRolesCapabilities()).approvalTimeout ?? '', /30\.5/, 'whole seconds only');
  draft.sessionRoles.approvalTimeoutSeconds = Number.NaN;
  assert.ok(validateSessionRolesDraft(draft, sessionRolesCapabilities()).approvalTimeout, 'an empty field is refused');
});
