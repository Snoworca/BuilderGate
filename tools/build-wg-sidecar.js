#!/usr/bin/env node
// OPS-WG-001: builds the bg-wg WireGuard sidecar (server/wg-sidecar, Go, CGO_ENABLED=0).
//
//   node tools/build-wg-sidecar.js                          host build -> server/wg-sidecar/dist/bg-wg[.exe]
//   node tools/build-wg-sidecar.js --goos linux --goarch arm64 [--output <file>]
//
// build-daemon-exe.js and build-portable-runtime.js require() this to put the
// sidecar next to the runtime executable of every release target.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WG_SIDECAR_DIR = path.join(ROOT, 'server', 'wg-sidecar');
const WG_SIDECAR_BASENAME = 'bg-wg';
const PACKAGE_VERSION = String(require(path.join(ROOT, 'package.json')).version ?? '').trim();

const GOOS_BY_PLATFORM = Object.freeze({ win32: 'windows', darwin: 'darwin', linux: 'linux' });
const GOARCH_BY_ARCH = Object.freeze({ x64: 'amd64', arm64: 'arm64' });

function wgSidecarFileName(goosOrPlatform) {
  const windows = goosOrPlatform === 'windows' || goosOrPlatform === 'win32';
  return windows ? `${WG_SIDECAR_BASENAME}.exe` : WG_SIDECAR_BASENAME;
}

function goTargetFor(platform, arch) {
  const goos = GOOS_BY_PLATFORM[platform];
  const goarch = GOARCH_BY_ARCH[arch];
  if (!goos || !goarch) {
    throw new Error(`[wg-build] no Go target for ${platform}/${arch}`);
  }
  return { goos, goarch };
}

function defaultOutputPath(goos) {
  return path.join(WG_SIDECAR_DIR, 'dist', wgSidecarFileName(goos));
}

function buildWgSidecar(options = {}) {
  const host = goTargetFor(process.platform, process.arch);
  const goos = options.goos ?? host.goos;
  const goarch = options.goarch ?? host.goarch;
  const output = path.resolve(options.output ?? defaultOutputPath(goos));
  const log = options.log ?? console.log;
  fs.mkdirSync(path.dirname(output), { recursive: true });

  const args = [
    'build',
    '-trimpath',
    '-ldflags', `-s -w -X main.version=${PACKAGE_VERSION || 'dev'}`,
    '-o', output,
    '.',
  ];
  log(`[wg-build] go ${args.join(' ')} (GOOS=${goos} GOARCH=${goarch} CGO_ENABLED=0)`);
  const result = spawnSync('go', args, {
    cwd: WG_SIDECAR_DIR,
    stdio: 'inherit',
    env: { ...process.env, GOOS: goos, GOARCH: goarch, CGO_ENABLED: '0', GOFLAGS: '-mod=readonly' },
  });
  if (result.error) {
    throw new Error(`[wg-build] could not run go (is Go installed?): ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`[wg-build] go build failed for ${goos}/${goarch} (exit ${result.status})`);
  }
  if (!fs.existsSync(output)) {
    throw new Error(`[wg-build] go build produced no file: ${output}`);
  }
  if (goos !== 'windows') {
    fs.chmodSync(output, 0o755);
  }
  return output;
}

// Builds the sidecar for a release profile ({ platform, arch }) into dir.
function buildWgSidecarInto(dir, target, options = {}) {
  const { goos, goarch } = goTargetFor(target.platform, target.arch);
  return buildWgSidecar({ ...options, goos, goarch, output: path.join(dir, wgSidecarFileName(goos)) });
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (!value) throw new Error(`${arg} needs a value`);
      i += 1;
      return value;
    };
    if (arg === '--goos') options.goos = next();
    else if (arg === '--goarch') options.goarch = next();
    else if (arg === '--output') options.output = next();
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node tools/build-wg-sidecar.js [--goos <os>] [--goarch <arch>] [--output <file>]');
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

if (require.main === module) {
  try {
    const output = buildWgSidecar(parseArgs(process.argv.slice(2)));
    console.log(`[wg-build] ${output}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

module.exports = {
  WG_SIDECAR_BASENAME,
  WG_SIDECAR_DIR,
  buildWgSidecar,
  buildWgSidecarInto,
  goTargetFor,
  wgSidecarFileName,
};
