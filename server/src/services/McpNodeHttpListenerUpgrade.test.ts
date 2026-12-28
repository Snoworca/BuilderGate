// FR-MCP-016 (#233): the MCP listener hands WebSocket upgrades to the peer link and refuses the rest.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import WebSocket from 'ws';
import { closeMcpNodeHttpListener, createMcpNodeHttpListener } from './McpNodeHttpListener.js';

test('FR-MCP-016: upgrades go to onUpgrade; one it does not take is closed', async () => {
  const seen: string[] = [];
  const handle = await createMcpNodeHttpListener({ bindHost: '127.0.0.1', port: 0 }, () => ({ status: 200, body: {} }), {
    onUpgrade: (request, socket) => {
      seen.push(request.url ?? '');
      if (request.url !== '/mcp/peer') return false;
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      return true;
    },
  });
  try {
    const attempt = (path: string) => new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}${path}`);
      ws.on('unexpected-response', (_req, res) => resolve(`status ${res.statusCode}`));
      ws.on('error', (error) => resolve(`error ${(error as NodeJS.ErrnoException).code ?? error.message}`));
    });
    assert.equal(await attempt('/mcp/peer'), 'status 403');
    assert.match(await attempt('/other'), /^error/);
    assert.deepEqual(seen, ['/mcp/peer', '/other']);
  } finally {
    handle.server.closeAllConnections?.();
    await closeMcpNodeHttpListener(handle);
  }
});

test('FR-MCP-016: closing the listener also closes the links it accepted, so turning MCP off finishes', async () => {
  const { WebSocketServer } = await import('ws');
  const wss = new WebSocketServer({ noServer: true });
  const handle = await createMcpNodeHttpListener({ bindHost: '127.0.0.1', port: 0 }, () => ({ status: 200, body: {} }), {
    onUpgrade: (request, socket, head) => {
      wss.handleUpgrade(request, socket, head, () => {});
      return true;
    },
  });
  const client = new WebSocket(`ws://127.0.0.1:${handle.port}/mcp/peer`);
  await new Promise((resolve) => client.on('open', resolve));
  const clientClosed = new Promise((resolve) => client.on('close', resolve));
  const closed = await Promise.race([
    closeMcpNodeHttpListener(handle).then(() => 'closed'),
    new Promise((resolve) => setTimeout(() => resolve('still open after 2 s'), 2_000)),
  ]);
  assert.equal(closed, 'closed');
  await clientClosed;
  wss.close();
});

test('FR-MCP-021: /mcp/fu goes to onRawRequest before the body is read, and requests carry their origin', async () => {
  const dispatched: Array<Record<string, unknown>> = [];
  const handle = await createMcpNodeHttpListener({ bindHost: '127.0.0.1', port: 0 }, (request) => {
    dispatched.push(request as Record<string, unknown>);
    return { status: 200, body: {} };
  }, {
    onRawRequest: (req, res) => {
      if (!req.url?.startsWith('/mcp/fu')) return false;
      res.end('raw');
      return true;
    },
  });
  try {
    const raw = await fetch(`http://127.0.0.1:${handle.port}/mcp/fu?t=x`, { method: 'PUT', body: 'bytes' });
    assert.equal(await raw.text(), 'raw');
    await fetch(`http://127.0.0.1:${handle.port}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]!.origin, `http://127.0.0.1:${handle.port}`);
  } finally {
    handle.server.closeAllConnections?.();
    await closeMcpNodeHttpListener(handle);
  }
});

test('FR-MCP-021: a raw handler that throws answers 500 and the server stays up; long uploads are not cut at 5 minutes', async () => {
  const net = await import('node:net');
  const handle = await createMcpNodeHttpListener({ bindHost: '127.0.0.1', port: 0 }, () => ({ status: 200, body: {} }), {
    onRawRequest: (req) => {
      new URL(req.url ?? '/', 'http://x');
      return false;
    },
  });
  try {
    assert.equal(handle.server.requestTimeout, 0);
    const reply = await new Promise<string>((resolve) => {
      const socket = net.connect(handle.port, '127.0.0.1', () => socket.write('GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let text = '';
      socket.on('data', (chunk) => { text += String(chunk); });
      socket.on('close', () => resolve(text));
      socket.on('error', () => resolve(text));
    });
    assert.match(reply, /^HTTP\/1\.1 500/);
    const alive = await fetch(`http://127.0.0.1:${handle.port}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(alive.status, 200);
  } finally {
    handle.server.closeAllConnections?.();
    await closeMcpNodeHttpListener(handle);
  }
});

test('SEC-BGSTAB-002 AC-1 AC-3: a handler that throws closes that socket only, and a bad Host header is answered', async () => {
  const net = await import('node:net');
  const paths: unknown[] = [];
  const handle = await createMcpNodeHttpListener({ bindHost: '127.0.0.1', port: 0 }, (request) => {
    paths.push((request as Record<string, unknown>).path);
    return { status: 200, body: {} };
  }, { onUpgrade: () => { throw new Error('boom'); } });
  const send = (lines: string) => new Promise<string>((resolve, reject) => {
    const socket = net.connect(handle.port, '127.0.0.1');
    let text = '';
    socket.setTimeout(3_000, () => { socket.destroy(); reject(new Error('the server left the socket open')); });
    socket.on('data', (chunk) => { text += chunk.toString(); });
    socket.on('error', () => {});
    socket.on('close', () => resolve(text));
    socket.write(lines);
  });
  try {
    await send('GET /mcp/peer HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    assert.match(await send('GET /mcp HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 200/);
    assert.deepEqual(paths, ['/mcp']);
  } finally {
    handle.server.closeAllConnections?.();
    await closeMcpNodeHttpListener(handle);
  }
});

test('SEC-BGSTAB-002 AC-1: a connection reset while its upgrade is handled, or after it was refused, does not throw', async () => {
  const { Duplex } = await import('node:stream');
  let answer = true;
  const guarded: boolean[] = [];
  const handle = await createMcpNodeHttpListener({ bindHost: '127.0.0.1', port: 0 }, () => ({ status: 200, body: {} }), {
    onUpgrade: (_request, socket) => { guarded.push(socket.listenerCount('error') > 0); return answer; },
  });
  try {
    for (answer of [true, false]) {
      const socket = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
      handle.server.emit('upgrade', { url: '/mcp/peer', headers: {}, socket }, socket, Buffer.alloc(0));
      assert.doesNotThrow(() => socket.emit('error', Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET' })));
      socket.destroy();
    }
    assert.deepEqual(guarded, [true, true], 'guarded before the handler runs');
  } finally {
    await closeMcpNodeHttpListener(handle);
  }
});

test('FR-MCP-016 SEC-BGSTAB-002: an upgrade whose rest arrives while the listener closes is not taken, and the close ends', async () => {
  const net = await import('node:net');
  const taken: string[] = [];
  const handle = await createMcpNodeHttpListener({ bindHost: '127.0.0.1', port: 0 }, () => ({ status: 200, body: {} }), {
    onUpgrade: (request) => { taken.push(request.url ?? ''); return true; },
  });
  const socket = net.connect(handle.port, '127.0.0.1');
  socket.on('error', () => {});
  const arrived = new Promise<void>((resolve) => { handle.server.once('connection', (accepted) => accepted.once('data', () => resolve())); });
  socket.write('GET /mcp/peer HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\n');
  await arrived;
  const closed = closeMcpNodeHttpListener(handle).then(() => 'closed');
  socket.write('Upgrade: websocket\r\n\r\n');
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([closed, new Promise((resolve) => { timer = setTimeout(() => resolve('still open'), 3_000); })]);
  clearTimeout(timer);
  socket.destroy();
  assert.deepEqual([result, taken], ['closed', []]);
});

test('SEC-BGSTAB-002 AC-5: a client that sends nothing, or half of a request, does not keep the listener from closing', async () => {
  const net = await import('node:net');
  for (const sent of ['', 'POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nhalf']) {
    const handle = await createMcpNodeHttpListener({ bindHost: '127.0.0.1', port: 0 }, () => ({ status: 200, body: {} }));
    const accepted = new Promise<void>((resolve) => { handle.server.once('connection', () => resolve()); });
    const socket = net.connect(handle.port, '127.0.0.1');
    socket.on('error', () => {});
    if (sent) socket.write(sent);
    await accepted;
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      closeMcpNodeHttpListener(handle).then(() => 'closed'),
      new Promise((resolve) => { timer = setTimeout(() => resolve('still open'), 6_000); }),
    ]);
    clearTimeout(timer);
    socket.destroy();
    assert.equal(result, 'closed', JSON.stringify(sent));
  }
});

test('SEC-BGSTAB-002 AC-5: a request being answered when the listener closes still gets its answer', async () => {
  let answer: (() => void) | undefined;
  const asked = new Promise<void>((resolve) => { answer = resolve; });
  const handle = await createMcpNodeHttpListener({ bindHost: '127.0.0.1', port: 0 }, async () => {
    answer?.();
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { status: 200, body: { done: true } };
  });
  const reply = fetch(`http://127.0.0.1:${handle.port}/mcp`, { method: 'POST', body: '{}' }).then((response) => response.json());
  await asked;
  const closed = closeMcpNodeHttpListener(handle);
  assert.deepEqual(await reply, { done: true });
  await closed;
});
