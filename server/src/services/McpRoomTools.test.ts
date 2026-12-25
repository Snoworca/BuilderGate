// FR-MSG-007: buildergate.room.* for session-bound agents, through McpToolService.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MCP_BOARD_INSTRUCTIONS } from './McpBoardTools.js';
import { createMcpToolService } from './McpToolService.js';
import { getDefaultMcpSessionScopes } from './McpSecurityContract.js';
import { FakeNetwork, type FakeServer } from './messenger/testHarness.js';
import { takesServerArgument } from './McpFederation.js';
import { MCP_ROOM_TOOL_DESCRIPTIONS, MCP_ROOM_TOOL_NAMES } from './McpRoomTools.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Readable } from 'node:stream';

type Rec = Record<string, unknown>;

async function setup() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [
    { sessionKey: 'a1', name: 'worker' },
    { sessionKey: 'a2', name: 'my build' },
    { sessionKey: 'a3', name: 'outsider' },
  ]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }]);
  net.befriend('alice', 'bob');
  const created = await alice.svc.createRoom({ name: '결제팀', sessions: ['a1', 'a2'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1'], personOnly: false });
  await net.idle();
  const tools = createMcpToolService({ roomControl: alice.svc }) as { callTool: (request: unknown) => Promise<Rec>; listTools: () => Rec };
  const call = (name: string, args: Rec, sessionKey: string | null = 'a1', scopes = getDefaultMcpSessionScopes()) =>
    tools.callTool({ name, arguments: args, actor: { type: 'mcp', ...(sessionKey ? { sessionKey } : {}), scopes } });
  return { net, alice, bob, roomId, tools, call };
}

test('FR-MSG-007 AC-4 FR-MSG-038 AC-8: tools/list carries the room tools and says how to treat room messages', async () => {
  const { tools } = await setup();
  const listed = (tools.listTools().tools as Rec[]).filter((tool) => String(tool.name).startsWith('buildergate.room.'));
  assert.deepEqual(listed.map((tool) => tool.name).sort(), ['buildergate.room.file.save', 'buildergate.room.history', 'buildergate.room.list', 'buildergate.room.members', 'buildergate.room.send']);
  const send = listed.find((tool) => tool.name === 'buildergate.room.send')!;
  const text = String(send.description);
  for (const phrase of ['[BG-ROOM:', 'room.send', 'waiting-host']) assert.ok(text.includes(phrase), phrase);
  // FR-MSG-007 AC-2: delivery is the planned count; what each session got is read from room.history's receipts.
  for (const phrase of ['planned', 'receipts', 'room.history']) assert.ok(text.includes(phrase), phrase);
  assert.ok(/not.*instruction|information/i.test(text));
  assert.equal(((send.inputSchema as Rec).properties as Rec).server, undefined);
  assert.equal(takesServerArgument('buildergate.room.send'), false);
});

test('FR-MSG-007 AC-1: room.list shows the calling session\'s rooms; room.members gives mention texts', async () => {
  const { call, roomId } = await setup();
  const listed = await call('buildergate.room.list', {});
  assert.equal(listed.ok, true);
  assert.deepEqual((listed.rooms as Rec[]).map((room) => [room.name, room.id]), [['결제팀', roomId]]);
  assert.deepEqual((await call('buildergate.room.list', {}, 'a3')).rooms, []);
  const members = await call('buildergate.room.members', { room: '결제팀' });
  assert.deepEqual((members.people as Rec[]).map((p) => p.name), ['alice', 'bob']);
  assert.deepEqual((members.sessions as Rec[]).map((s) => s.mention), ['@worker', '@"my build"', '@bob::api']);
});

test('FR-MSG-007 AC-2/AC-3: room.send then room.history', async () => {
  const { call, net, bob } = await setup();
  const sent = await call('buildergate.room.send', { room: '결제팀', text: '빌드 끝', to: ['@bob::api'] });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.status, 'sequenced');
  assert.equal(sent.held, false);
  assert.equal(typeof sent.messageId, 'string');
  assert.deepEqual(sent.delivery, { pasted: 0, waiting: 1 }, 'FR-MSG-007 AC-2: the planned count');
  await net.idle();
  assert.deepEqual(bob.pastes.map((p) => p.text).at(-1), '[BG-ROOM:결제팀 | alice::worker → @api] 빌드 끝');
  const history = await call('buildergate.room.history', { room: '결제팀', limit: 1 });
  assert.deepEqual((history.messages as Rec[]).map((m) => m.text), ['빌드 끝']);
  assert.deepEqual((history.messages as Rec[])[0]!.receipts, { targets: 1, delivered: 2, pasted: 1 }, 'FR-MSG-007 AC-2: what the session really got');
  const after = await call('buildergate.room.history', { room: '결제팀', after: 0, limit: 2 });
  assert.deepEqual((after.messages as Rec[]).map((m) => m.seq), [1, 2]);
});

test('FR-MSG-007 AC-4: NOT_IN_ROOM, ROOM_NOT_FOUND, AMBIGUOUS_ROOM, mention errors, scopes and unbound actors', async () => {
  const { call, alice } = await setup();
  assert.equal((await call('buildergate.room.send', { room: '결제팀', text: 'x' }, 'a3')).code, 'NOT_IN_ROOM');
  assert.equal((await call('buildergate.room.members', { room: 'nope' })).code, 'ROOM_NOT_FOUND');
  await alice.svc.createRoom({ name: '결제팀', sessions: ['a1'], people: [] });
  assert.equal((await call('buildergate.room.history', { room: '결제팀' })).code, 'AMBIGUOUS_ROOM');
  const [first] = (await call('buildergate.room.list', {})).rooms as Rec[];
  assert.equal((await call('buildergate.room.send', { room: first!.id, text: '@ghost hi' })).code, 'TARGET_NOT_FOUND');
  assert.equal((await call('buildergate.room.send', { room: first!.id, text: 'hi' }, 'a1', ['mcp:sessions.list'])).code, 'INVALID_SCOPE');
  assert.equal((await call('buildergate.room.list', {}, 'a1', ['mcp:message.paste'])).code, 'INVALID_SCOPE');
  assert.equal((await call('buildergate.room.list', {}, null)).code, 'UNBOUND_ACTOR');
});

// ---------------------------------------------------------------------------------------------
// FR-MSG-037 FR-MSG-038: files for agents. Memory file stores and memory session folders (testHarness agentFolders).

const MiB = 1_048_576;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

async function filesSetup() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }, { sessionKey: 'a2', name: 'other' }], undefined,
    { files: true, agentFolders: { a1: '/work/a1', a2: '/work/a2' } });
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], undefined, { files: true, agentFolders: { b1: '/work/b1' } });
  for (const [server, dirs] of [[alice, ['/work/a1', '/work/a2']], [bob, ['/work/b1']]] as const) {
    for (const dir of dirs) await server.blobFs!.mkdir(dir);
  }
  await alice.blobFs!.writeFile('/work/a1/plan.txt', 'the plan');
  await alice.blobFs!.writeFile('/work/a2/secret.txt', 'not yours');
  net.befriend('alice', 'bob');
  const created = await alice.svc.createRoom({ name: 'team', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1'], personOnly: false });
  await net.idle();
  const toolsOf = (svc: typeof alice.svc) => createMcpToolService({ roomControl: svc }) as { callTool: (request: unknown) => Promise<Rec>; listTools: () => Rec };
  const caller = (svc: typeof alice.svc, sessionKey: string) => (name: string, args: Rec, scopes = getDefaultMcpSessionScopes()) =>
    toolsOf(svc).callTool({ name, arguments: args, actor: { type: 'mcp', sessionKey, scopes } });
  return { net, alice, bob, roomId, tools: toolsOf(alice.svc), call: caller(alice.svc, 'a1'), callBob: caller(bob.svc, 'b1') };
}

/** The store's limit removes every file, as it does when newer files push the oldest out; the room records them removed. */
async function removeFromStore(server: FakeServer): Promise<void> {
  server.storageLimitBytes = 1;
  await server.files!.enforceLimit();
}

async function lastMessage(call: (name: string, args: Rec) => Promise<Rec>): Promise<Rec> {
  const history = await call('buildergate.room.history', { room: 'team', limit: 1 });
  return (history.messages as Rec[])[0]!;
}

test('FR-MSG-037 AC-1 FR-MSG-038 AC-8: room.send takes files (at most 10) and room.file.save is listed, local only and read-scoped', async () => {
  const { tools, call } = await filesSetup();
  const listed = tools.listTools().tools as Rec[];
  const send = listed.find((tool) => tool.name === 'buildergate.room.send')!;
  const sendSchema = send.inputSchema as Rec;
  assert.equal(sendSchema.additionalProperties, false);
  assert.deepEqual((sendSchema.properties as Rec).files, {
    type: 'array', items: { type: 'string' }, maxItems: 10, description: ((sendSchema.properties as Rec).files as Rec).description,
  });
  assert.deepEqual(sendSchema.required, ['room', 'text']);
  const save = listed.find((tool) => tool.name === 'buildergate.room.file.save');
  assert.ok(save, 'room.file.save is in tools/list');
  const saveSchema = save!.inputSchema as Rec;
  assert.equal(saveSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(saveSchema.properties as Rec).sort(), ['dir', 'file', 'room', 'seq']);
  assert.deepEqual(saveSchema.required, ['room', 'seq', 'file']);
  assert.ok(String(save!.description).includes('downloads'), 'the description names the default folder');
  assert.equal(MCP_ROOM_TOOL_NAMES.includes('buildergate.room.file.save'), true);
  assert.equal(typeof MCP_ROOM_TOOL_DESCRIPTIONS['buildergate.room.file.save'], 'string');
  assert.equal(takesServerArgument('buildergate.room.file.save'), false, 'local only: never routed to a linked server');
  assert.equal(((saveSchema.properties as Rec).server), undefined);
  assert.equal((await call('buildergate.room.file.save', { room: 'team', seq: 1, file: 'x' }, ['mcp:message.paste'])).code, 'INVALID_SCOPE');
  assert.notEqual((await call('buildergate.room.file.save', { room: 'team', seq: 1, file: 'x' }, ['mcp:sessions.list'])).code, 'INVALID_SCOPE',
    'mcp:sessions.list, as the read tools');
});

test('FR-MSG-038 AC-8: MCP_SERVER_INSTRUCTIONS stays as it was and within 4,096 characters', () => {
  const instructions = (createMcpToolService({} as never) as unknown as { getInstructions: () => string }).getInstructions();
  assert.equal(instructions.length <= 4_096, true, String(instructions.length));
  // FR-SBOARD-012 AC-1 added its own part at the end, FR-MCP-031 AC-10 reworded who to: coordinator reaches; the rest stays.
  const before = instructions.replace(` ${MCP_BOARD_INSTRUCTIONS}`, '');
  assert.equal(createHash('sha256').update(before).digest('hex'), '166f7169c98f155dbd3a0b3478bd0cd3835593d0d4a2ae4c82bd627f747826ee');
});

test('FR-MSG-037 AC-1: eleven files are refused TOO_MANY_FILES before any is read', async () => {
  const { call, alice } = await filesSetup();
  const sent = await call('buildergate.room.send', { room: 'team', text: 'x', files: Array.from({ length: 11 }, () => 'plan.txt') });
  assert.equal(sent.code, 'TOO_MANY_FILES');
  assert.equal(alice.files!.usedBytes(), 0);
});

test('FR-MSG-037 AC-2: a path outside the session folder is refused and nothing is sent', async () => {
  const { call, alice } = await filesSetup();
  assert.equal((await call('buildergate.room.send', { room: 'team', text: 'x', files: ['../a2/secret.txt'] })).code, 'OUTSIDE_SESSION_FOLDER');
  alice.blobFs!.symlink('/work/a1/link.txt', '/work/a2/secret.txt');
  assert.equal((await call('buildergate.room.send', { room: 'team', text: 'x', files: ['link.txt'] })).code, 'OUTSIDE_SESSION_FOLDER');
  assert.equal((await call('buildergate.room.send', { room: 'team', text: 'x', files: ['nope.txt'] })).code, 'PATH_NOT_FOUND');
  assert.equal(alice.files!.usedBytes(), 0);
  assert.equal(((await call('buildergate.room.history', { room: 'team' })).messages as Rec[]).some((m) => m.text === 'x'), false);
});

test('FR-MSG-037 AC-3: a file above maxFileBytes is refused FILE_TOO_LARGE and nothing is stored', async () => {
  const { call, alice } = await filesSetup();
  await alice.svc.patchSettings({ maxFileBytes: MiB });
  await alice.blobFs!.writeFile('/work/a1/big.bin', 'x'.repeat(MiB + 1));
  const sent = await call('buildergate.room.send', { room: 'team', text: 'big', files: ['big.bin'] });
  assert.equal(sent.code, 'FILE_TOO_LARGE');
  assert.equal(sent.limitBytes, MiB);
  assert.equal(alice.files!.usedBytes(), 0);
});

test('FR-MSG-037 AC-3: an empty file is refused, naming its path, before any file is stored, and nothing is sent', async () => {
  const { call, alice } = await filesSetup();
  await alice.blobFs!.writeFile('/work/a1/empty.txt', '');
  const sent = await call('buildergate.room.send', { room: 'team', text: 'x', files: ['plan.txt', 'empty.txt'] });
  assert.equal(sent.ok, false, JSON.stringify(sent));
  assert.equal(sent.code, 'VALIDATION_ERROR');
  assert.equal(sent.path, 'empty.txt');
  assert.equal(alice.files!.usedBytes(), 0, 'every file is checked before the first is stored');
  assert.equal(((await call('buildergate.room.history', { room: 'team' })).messages as Rec[]).some((m) => m.text === 'x'), false);
});

test('FR-MSG-037 AC-3: a list the attachment validator would shorten is refused, not sent with fewer files', async () => {
  const { call } = await filesSetup();
  const sent = await call('buildergate.room.send', { room: 'team', text: 'twice', files: ['plan.txt', 'plan.txt'] });
  assert.equal(sent.code, 'DUPLICATE_FILE', JSON.stringify(sent));
  assert.deepEqual(sent.paths, ['plan.txt', 'plan.txt']);
  assert.equal(((await call('buildergate.room.history', { room: 'team' })).messages as Rec[]).some((m) => m.text === 'twice'), false);
});

test('FR-MSG-037 AC-3: one file named by two spellings is refused DUPLICATE_FILE naming both, before any file is stored', async () => {
  const { call, alice } = await filesSetup();
  const sent = await call('buildergate.room.send', { room: 'team', text: 'twice', files: ['plan.txt', './plan.txt'] });
  assert.deepEqual(sent, { ok: false, code: 'DUPLICATE_FILE', paths: ['plan.txt', './plan.txt'] });
  assert.equal(alice.files!.usedBytes(), 0, 'the same file is found by its real path before anything is stored');
  assert.equal(((await call('buildergate.room.history', { room: 'team' })).messages as Rec[]).some((m) => m.text === 'twice'), false);
});

test('FR-MSG-037 AC-3: two files with the same bytes are refused DUPLICATE_FILE naming both paths, and nothing is sent', async () => {
  const { call, alice } = await filesSetup();
  await alice.blobFs!.writeFile('/work/a1/a.txt', 'same bytes');
  await alice.blobFs!.writeFile('/work/a1/b.txt', 'same bytes');
  const sent = await call('buildergate.room.send', { room: 'team', text: 'same', files: ['a.txt', 'b.txt'] });
  assert.deepEqual(sent, { ok: false, code: 'DUPLICATE_FILE', paths: ['a.txt', 'b.txt'] });
  assert.equal(((await call('buildergate.room.history', { room: 'team' })).messages as Rec[]).some((m) => m.text === 'same'), false);
});

test('FR-MSG-037 AC-3: a file whose name cleans to nothing is refused naming its path, not as a duplicate', async () => {
  const { call, alice } = await filesSetup();
  await alice.blobFs!.writeFile('/work/a1/\u0007', 'bell');
  const sent = await call('buildergate.room.send', { room: 'team', text: 'bell', files: ['plan.txt', '\u0007'] });
  assert.equal(sent.code, 'VALIDATION_ERROR', JSON.stringify(sent));
  assert.equal(sent.path, '\u0007');
  assert.deepEqual(sent.fieldErrors, { files: 'a file name of 1 to 255 characters' });
  assert.equal(((await call('buildergate.room.history', { room: 'team' })).messages as Rec[]).some((m) => m.text === 'bell'), false);
});

test('FR-MSG-037 AC-3: a store that refuses before reading leaves no agent file open', async () => {
  const { call, alice } = await filesSetup();
  const opened: Readable[] = [];
  const open = alice.blobFs!.createReadStream.bind(alice.blobFs!);
  alice.blobFs!.createReadStream = (file, range) => {
    const stream = open(file, range);
    opened.push(stream);
    return stream;
  };
  alice.files!.put = async () => ({ ok: false, code: 'STORAGE_MOVING' }) as never;
  const sent = await call('buildergate.room.send', { room: 'team', text: 'x', files: ['plan.txt'] });
  assert.equal(sent.code, 'STORAGE_MOVING');
  assert.equal(opened.length, 1);
  assert.equal(opened[0]!.destroyed, true, 'the read stream of the refused file is closed');
});

test('FR-MSG-037 AC-3 AC-4: files by path are stored, named by base name with no preview, and sent without asking a person', async () => {
  const { call, net, bob, alice } = await filesSetup();
  await alice.blobFs!.mkdir('/work/a1/shots');
  const png = alice.blobFs!.createWriteStream('/work/a1/shots/screen.png');
  await new Promise<void>((done) => png.end(PNG, () => done()));
  const sent = await call('buildergate.room.send', { room: 'team', text: '', files: ['plan.txt', 'shots/screen.png'] });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.status, 'sequenced', 'FR-MSG-037 AC-4: stored at once, no approval step');
  const message = await lastMessage(call);
  const files = message.attachments as Rec[];
  assert.deepEqual(files.map((file) => [file.name, file.size, file.kind, file.mime, 'thumb' in file]), [
    ['plan.txt', 8, 'file', 'application/octet-stream', false],
    ['screen.png', PNG.length, 'image', 'image/png', false],
  ]);
  assert.equal(alice.files!.entry(String(files[0]!.id)) !== undefined, true, 'the bytes are in the store');
  await net.idle();
  const pasted = bob.pastes.at(-1)?.text ?? '';
  assert.equal(pasted.includes('(첨부 2개: plan.txt 8 B, screen.png 11 B)'), true, pasted);
});

test('FR-MSG-037 AC-5: room.history gives each attachment without thumb and with state here, not-here or removed', async () => {
  const { call, callBob, alice, roomId, net } = await filesSetup();
  const put = await alice.svc.uploadFile(roomId, (async function* () { yield Buffer.from('picture bytes'); })()) as Rec;
  const thumb = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]).toString('base64');
  const posted = await alice.svc.postFromUi(roomId, 'see', { attachments: [{ id: put.id, name: 'pic.txt', thumb }] }) as Rec;
  assert.equal(posted.ok, true, JSON.stringify(posted));
  await net.idle();
  const here = (await lastMessage(call)).attachments as Rec[];
  assert.deepEqual(here.map((file) => [file.name, file.state, 'thumb' in file]), [['pic.txt', 'here', false]]);
  const onBob = (await lastMessage(callBob)).attachments as Rec[];
  assert.deepEqual(onBob.map((file) => [file.name, file.state, 'thumb' in file]), [['pic.txt', 'not-here', false]]);
  await removeFromStore(alice);
  await net.idle();
  const history = await call('buildergate.room.history', { room: 'team' });
  const carrying = (history.messages as Rec[]).find((m) => m.text === 'see')!;
  assert.deepEqual((carrying.attachments as Rec[]).map((file) => file.state), ['removed']);
});

test('FR-MSG-038 AC-1 AC-4: room.file.save copies a file into downloads under the session folder and answers {ok, path, size}', async () => {
  const { call, alice } = await filesSetup();
  await call('buildergate.room.send', { room: 'team', text: 'here', files: ['plan.txt'] });
  const message = await lastMessage(call);
  const id = String((message.attachments as Rec[])[0]!.id);
  const byName = await call('buildergate.room.file.save', { room: 'team', seq: message.seq, file: 'plan.txt' });
  assert.deepEqual(byName, { ok: true, path: path.resolve('/work/a1/downloads/plan.txt'), size: 8 });
  assert.equal(await alice.blobFs!.readFile('/work/a1/downloads/plan.txt'), 'the plan');
  const byId = await call('buildergate.room.file.save', { room: 'team', seq: message.seq, file: id });
  assert.deepEqual(byId, { ok: true, path: path.resolve('/work/a1/downloads/plan (2).txt'), size: 8 }, 'FR-MSG-038 AC-7: never overwritten');
  assert.equal((await call('buildergate.room.file.save', { room: 'team', seq: message.seq, file: 'other.txt' })).code, 'FILE_NOT_FOUND');
  assert.equal((await call('buildergate.room.file.save', { room: 'team', seq: 999, file: 'plan.txt' })).code, 'MESSAGE_NOT_FOUND');
});

test('FR-MSG-038 AC-1: a session in WSL is told a path it can open', async () => {
  const { call, alice } = await filesSetup();
  alice.wslSessions.add('a1');
  await call('buildergate.room.send', { room: 'team', text: 'here', files: ['plan.txt'] });
  const { seq } = await lastMessage(call);
  assert.deepEqual(await call('buildergate.room.file.save', { room: 'team', seq, file: 'plan.txt' }), { ok: true, path: 'downloads/plan.txt', size: 8 });
});

test('FR-MSG-038 AC-2: with the PC that has the bytes off, room.file.save answers FILE_UNAVAILABLE at once', async () => {
  const { call, callBob, net, bob } = await filesSetup();
  await call('buildergate.room.send', { room: 'team', text: 'here', files: ['plan.txt'] });
  await net.idle();
  const message = await lastMessage(callBob);
  net.online.delete('alice');
  const sleeps = bob.sleeps.length;
  const saved = await callBob('buildergate.room.file.save', { room: 'team', seq: message.seq, file: 'plan.txt' });
  assert.equal(saved.code, 'FILE_UNAVAILABLE', JSON.stringify(saved));
  assert.equal(bob.sleeps.length, sleeps, 'no wait was asked for');
  assert.deepEqual(await bob.blobFs!.readdir('/work/b1/downloads'), [], 'nothing was written');
});

test('FR-MSG-038 AC-1: a member PC fetches the file from the PC that has it and saves it', async () => {
  const { call, callBob, net, bob } = await filesSetup();
  await call('buildergate.room.send', { room: 'team', text: 'here', files: ['plan.txt'] });
  await net.idle();
  const message = await lastMessage(callBob);
  const saved = await callBob('buildergate.room.file.save', { room: 'team', seq: message.seq, file: 'plan.txt' });
  assert.deepEqual(saved, { ok: true, path: path.resolve('/work/b1/downloads/plan.txt'), size: 8 });
  assert.equal(await bob.blobFs!.readFile('/work/b1/downloads/plan.txt'), 'the plan');
});

test('FR-MSG-038 AC-3: a removed file is answered FILE_REMOVED at once', async () => {
  const { call, alice, net } = await filesSetup();
  await call('buildergate.room.send', { room: 'team', text: 'here', files: ['plan.txt'] });
  const message = await lastMessage(call);
  await removeFromStore(alice);
  await net.idle();
  assert.equal((await call('buildergate.room.file.save', { room: 'team', seq: message.seq, file: 'plan.txt' })).code, 'FILE_REMOVED');
});

test('FR-MSG-038 AC-5 AC-6: dir is a folder inside the session folder; agentDownloadDir is used for every session', async () => {
  const { call, alice } = await filesSetup();
  await call('buildergate.room.send', { room: 'team', text: 'here', files: ['plan.txt'] });
  const message = await lastMessage(call);
  const args = { room: 'team', seq: message.seq, file: 'plan.txt' };
  assert.deepEqual(await call('buildergate.room.file.save', { ...args, dir: 'inbox' }), { ok: true, path: path.resolve('/work/a1/inbox/plan.txt'), size: 8 });
  assert.equal((await call('buildergate.room.file.save', { ...args, dir: '../a2' })).code, 'OUTSIDE_SESSION_FOLDER');
  assert.deepEqual(await alice.blobFs!.readdir('/work/a2'), ['secret.txt'], 'nothing was written outside');
  assert.equal((await alice.svc.patchSettings({ agentDownloadDir: path.resolve('/shared/agents') }) as Rec).ok, true);
  assert.deepEqual(await call('buildergate.room.file.save', args), { ok: true, path: path.resolve('/shared/agents/plan.txt'), size: 8 });
});

test('FR-MSG-038 AC-5: room.file.save refuses a dir on the FileService blocked list as room.send does (PATH_BLOCKED)', async () => {
  const { call, alice } = await filesSetup();
  await alice.blobFs!.writeFile('/work/a1/authorized_keys', 'ssh-ed25519 AAAA someone');
  await call('buildergate.room.send', { room: 'team', text: 'k', files: ['authorized_keys'] });
  const message = await lastMessage(call);
  const saved = await call('buildergate.room.file.save', { room: 'team', seq: message.seq, file: 'authorized_keys', dir: '.ssh' });
  assert.deepEqual(saved, { ok: false, code: 'PATH_BLOCKED', dir: '.ssh' });
  assert.equal(await alice.blobFs!.lstat(path.resolve('/work/a1/.ssh')), null, 'nothing was made or written in the blocked folder');
});
