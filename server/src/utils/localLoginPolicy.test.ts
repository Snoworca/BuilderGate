import assert from 'node:assert/strict';
import test from 'node:test';
import { whyRequestIsRemote } from './localLoginPolicy.js';

const from = (headers: Record<string, string>) => whyRequestIsRemote({ remoteAddress: '127.0.0.1', headers: { host: 'localhost:2002', ...headers } });

// Node hands header names over in lower case.
test('SEC-BGSTAB-009 AC-2: the headers that proxies, CDNs and tunnels add make a loopback request remote', () => {
  for (const name of [
    'x-forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwardedfor', 'x-original-forwarded-for', 'forwarded', 'via',
    'x-real-ip', 'x-client-ip', 'x-cluster-client-ip', 'true-client-ip', 'cf-connecting-ip', 'cf-ray', 'fastly-client-ip',
    'x-envoy-external-address', 'x-azure-clientip', 'tailscale-user-login',
  ]) assert.equal(from({ [name]: '203.0.113.5' }), 'proxied', name);
});

test('SEC-BGSTAB-009 AC-3: what a browser on this computer sends stays local', () => {
  assert.equal(from({
    origin: 'https://localhost:2002', referer: 'https://localhost:2002/', cookie: 'a=b', 'user-agent': 'Mozilla/5.0', accept: '*/*',
    'accept-language': 'ko', 'accept-encoding': 'gzip', 'sec-fetch-site': 'same-origin', 'sec-ch-ua': 'x', 'x-client-id': 'c1',
    connection: 'keep-alive', 'content-type': 'application/json', 'content-length': '2', dnt: '1', priority: 'u=1',
  }), null);
});
