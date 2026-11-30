#!/usr/bin/env node
// Test double for bg-wg (FR-WG-001, FR-WG-002). Speaks the sidecar line protocol and records
// what it received so tests can check what the server sent and how.
//   FAKE_WG_LOG           file to append JSON records to ({kind:'boot'|'request', ...})
//   FAKE_WG_CRASH_ONCE    file path; when it does not exist yet, the first `start` succeeds and
//                         the process then exits with code 3 (the file is created first)
//   FAKE_WG_BIND_FAIL     when set, `start` answers ok:false like a port already in use
//   FAKE_WG_HANDSHAKE     unix seconds reported as lastHandshakeUnix for every peer
import fs from 'node:fs';
import readline from 'node:readline';

if (process.argv.includes('--version')) {
  process.stdout.write('bg-wg fake 0.0.0\n');
  process.exit(0);
}

const logPath = process.env.FAKE_WG_LOG;
const record = (entry) => {
  if (logPath) fs.appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
};
record({ kind: 'boot', argv: process.argv.slice(2), env: process.env });

let started = false;
const peers = new Map();
const reply = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  record({ kind: 'request', request: req });
  const { id, op } = req;
  switch (op) {
    case 'start': {
      if (started) return reply({ id, ok: false, error: 'already started' });
      if (process.env.FAKE_WG_BIND_FAIL) return reply({ id, ok: false, error: `listen udp :${req.listenPort}: address already in use` });
      started = true;
      for (const p of req.peers ?? []) peers.set(p.publicKey, p.allowedIp);
      reply({ id, ok: true });
      const crashFlag = process.env.FAKE_WG_CRASH_ONCE;
      if (crashFlag && !fs.existsSync(crashFlag)) {
        fs.writeFileSync(crashFlag, 'crashed');
        setTimeout(() => process.exit(3), 50);
      }
      return undefined;
    }
    case 'addPeer':
      peers.set(req.publicKey, req.allowedIp);
      return reply({ id, ok: true });
    case 'removePeer':
      peers.delete(req.publicKey);
      return reply({ id, ok: true });
    case 'status': {
      const hs = Number(process.env.FAKE_WG_HANDSHAKE ?? 0);
      return reply({
        id,
        ok: true,
        peers: [...peers.keys()].map((publicKey) => ({ publicKey, lastHandshakeUnix: hs, rxBytes: 0, txBytes: 0 })),
      });
    }
    default:
      return reply({ id, ok: false, error: `unknown op ${op}` });
  }
});
rl.on('close', () => {
  record({ kind: 'eof' });
  process.exit(0);
});
