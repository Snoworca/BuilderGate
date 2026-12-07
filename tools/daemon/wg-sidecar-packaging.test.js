// OPS-WG-001: every release target ships the bg-wg sidecar next to its runtime executable.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  MAC_APP_BUNDLE_NAME,
  TARGET_PROFILES,
  createMacAppBundle,
  getExecutableNames,
  validateBuildOutput,
} = require('../build-daemon-exe');
const { validatePortableBuildOutput, portableWgSidecarPath } = require('../build-portable-runtime');
const { goTargetFor, wgSidecarFileName } = require('../build-wg-sidecar');

const ROOT = path.resolve(__dirname, '..', '..');

function touch(filePath, content = '') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

test('OPS-WG-001 AC-1: every release profile maps to a CGO-free Go target', () => {
  const expected = {
    'win-amd64': ['windows', 'amd64'],
    'win-arm64': ['windows', 'arm64'],
    'linux-amd64': ['linux', 'amd64'],
    'linux-arm64': ['linux', 'arm64'],
    'macos-arm64': ['darwin', 'arm64'],
  };
  assert.deepEqual(Object.keys(TARGET_PROFILES).sort(), Object.keys(expected).sort());
  for (const [name, profile] of Object.entries(TARGET_PROFILES)) {
    const { goos, goarch } = goTargetFor(profile.platform, profile.arch);
    assert.deepEqual([goos, goarch], expected[name], name);
  }
  assert.deepEqual(goTargetFor('darwin', 'x64'), { goos: 'darwin', goarch: 'amd64' });
  assert.equal(wgSidecarFileName('win32'), 'bg-wg.exe');
  assert.equal(wgSidecarFileName('linux'), 'bg-wg');
  assert.equal(getExecutableNames('win32').wgSidecarName, 'bg-wg.exe');
  assert.equal(getExecutableNames('darwin').wgSidecarName, 'bg-wg');
  const script = fs.readFileSync(path.join(ROOT, 'tools', 'build-wg-sidecar.js'), 'utf8');
  assert.match(script, /CGO_ENABLED: '0'/);
});

test('OPS-WG-001 AC-2: the single-file build fails without the sidecar beside the executable', () => {
  const checkedNames = [];
  for (const platform of ['win32', 'linux']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-wg-pack-'));
    const { appExeName, wgSidecarName } = getExecutableNames(platform);
    touch(path.join(dir, appExeName));
    touch(path.join(dir, 'web', 'index.html'));
    touch(path.join(dir, 'shell-integration', 'bash-osc133.sh'));
    touch(path.join(dir, 'config.json5'));
    touch(path.join(dir, 'config.json5.example'));
    touch(path.join(dir, 'README.md'));
    touch(path.join(dir, 'BuilderGate.svg'));
    touch(path.join(dir, 'BuilderGate.ico'));
    assert.throws(() => validateBuildOutput(dir, { platform }), new RegExp(wgSidecarName.replace('.', '\\.')));
    checkedNames.push(wgSidecarName);
  }
  assert.deepEqual(checkedNames, ['bg-wg.exe', 'bg-wg']);
});

test('OPS-WG-001 AC-1: the macOS app bundle carries bg-wg next to its runtime executable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-wg-mac-'));
  touch(path.join(dir, 'buildergate'));
  touch(path.join(dir, 'bg-wg'), 'sidecar');
  touch(path.join(dir, 'BuilderGate.icns'));
  createMacAppBundle(dir, { platform: 'darwin', log: () => {} });
  const inBundle = path.join(dir, MAC_APP_BUNDLE_NAME, 'Contents', 'Resources', 'runtime', 'bg-wg');
  assert.equal(fs.readFileSync(inBundle, 'utf8'), 'sidecar');
  assert.equal(fs.statSync(inBundle).mode & 0o111, 0o111, 'executable bit');
});

test('OPS-WG-001 AC-1: the portable runtime puts bg-wg next to its node executable', () => {
  assert.equal(portableWgSidecarPath('/out', 'win32'), path.join('/out', 'node', 'bg-wg.exe'));
  assert.equal(portableWgSidecarPath('/out', 'linux'), path.join('/out', 'node', 'bin', 'bg-wg'));
  assert.equal(typeof validatePortableBuildOutput, 'function');
});

test('OPS-WG-001 AC-2/AC-3: the release check requires bg-wg and the notices name wireguard-go and gVisor', () => {
  const release = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(release, /\[isWindows \? 'bg-wg\.exe' : 'bg-wg', 'WireGuard sidecar'\]/);
  assert.match(release, /BuilderGate\.app\/Contents\/Resources\/runtime\/bg-wg/);
  assert.match(release, /actions\/setup-go@/);
  assert.match(release, /"bg-wg"/, 'the Homebrew formula installs bg-wg');
  const notices = fs.readFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const wg = notices.slice(notices.indexOf('## WireGuard/wireguard-go'));
  assert.ok(notices.includes('## WireGuard/wireguard-go'));
  for (const text of ['MIT', 'Copyright (C) 2017-2025 WireGuard LLC', 'Permission is hereby granted']) {
    assert.ok(wg.includes(text), `wireguard-go section: ${text}`);
  }
  const gvisor = notices.slice(notices.indexOf('## google/gvisor'));
  assert.ok(notices.includes('## google/gvisor'));
  for (const text of ['Apache-2.0', 'Version 2.0, January 2004', 'END OF TERMS AND CONDITIONS', 'The gVisor Authors']) {
    assert.ok(gvisor.includes(text), `gVisor section: ${text}`);
  }
});
