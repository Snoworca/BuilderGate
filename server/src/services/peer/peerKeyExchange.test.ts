// SEC-MSG-003 (#509): the hello proof and the sealing of keys, without sockets. The whole flow on real sockets is
// messenger/contactKeySecrecy.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  answerPeerChallenge, createKeyExchange, createPeerChallenge, openSecrets, openText, peerKeyHash, readHelloProof, sealSecrets, sealText,
} from './peerKeyExchange.js';

const alice = { node: 'alice', epoch: 'a1', heartbeatMs: 15_000 };
const bob = { node: 'bob', epoch: 'b1', heartbeatMs: 15_000 };

function shakeHands(key = 'the-key') {
  const challenge = createPeerChallenge();
  const answer = answerPeerChallenge(challenge.text, key, alice)!;
  const hello = readHelloProof(challenge, answer.fields, alice)!;
  assert.equal(hello.proof.matches(peerKeyHash(key)), true);
  const welcome = hello.welcome(bob, false)!;
  return { challenge, answer, hello, welcome, dialer: answer.confirm(bob, welcome.proof, false)!.cipher, acceptor: welcome.cipher };
}

test('SEC-MSG-003 AC-2: a proof counts for its challenge, its key and its sender only', () => {
  const { challenge, answer } = shakeHands();
  const matches = (toChallenge: typeof challenge, fields: typeof answer.fields, dialer: typeof alice, key: string) =>
    readHelloProof(toChallenge, fields, dialer)!.proof.matches(peerKeyHash(key));
  assert.equal(matches(challenge, answer.fields, alice, 'the-key'), true);
  assert.equal(matches(createPeerChallenge(), answer.fields, alice, 'the-key'), false);
  assert.equal(matches(challenge, answer.fields, { ...alice, node: 'mallory' }, 'the-key'), false);
  assert.equal(matches(challenge, answer.fields, { ...alice, epoch: 'a2' }, 'the-key'), false);
  assert.equal(matches(challenge, { ...answer.fields, kx: createKeyExchange().publicKey }, alice, 'the-key'), false);
  assert.equal(matches(challenge, answer.fields, alice, 'another-key'), false);
});

test('SEC-MSG-003 AC-2: a proof sent back to its sender is no proof', () => {
  const { answer, welcome } = shakeHands();
  assert.ok(answer.confirm(bob, welcome.proof, false));
  assert.equal(answer.confirm(bob, answer.fields.proof, false), undefined);
  assert.equal(answer.confirm({ ...bob, node: 'mallory' }, welcome.proof, false), undefined);
  assert.equal(answer.confirm(bob, undefined, false), undefined);
});

test('SEC-MSG-003 AC-1: no welcome is made for a hello that matched no key', () => {
  const challenge = createPeerChallenge();
  const hello = readHelloProof(challenge, answerPeerChallenge(challenge.text, 'the-key', alice)!.fields, alice)!;
  assert.equal(hello.proof.matches(peerKeyHash('another-key')), false);
  assert.equal(hello.welcome(bob, false), undefined);
});

test('SEC-MSG-003 AC-1: malformed values and a public key that gives a predictable secret are refused', () => {
  const zero = 'A'.repeat(43);
  assert.equal(createKeyExchange().sharedSecret(zero), undefined);
  const challenge = createPeerChallenge();
  for (const text of ['', 'x', `${challenge.nonce}.${zero}`, `${challenge.text}.x`, `short.${challenge.exchange.publicKey}`]) {
    assert.equal(answerPeerChallenge(text, 'the-key', alice), undefined, text);
  }
  const { fields } = answerPeerChallenge(challenge.text, 'the-key', alice)!;
  for (const broken of [{}, { ...fields, nonce: 'x' }, { ...fields, kx: zero }, { ...fields, kx: 5 }, { ...fields, proof: undefined }]) {
    assert.equal(readHelloProof(challenge, broken, alice), undefined);
  }
});

test('SEC-MSG-003 AC-1: a sealed text opens with its key and for its purpose only', () => {
  const key = peerKeyHash('k');
  const sealed = sealText(key, 'secret', 'for a');
  assert.equal(openText(key, sealed, 'for a'), 'secret');
  assert.equal(openText(key, sealed, 'for b'), undefined);
  assert.equal(openText(peerKeyHash('other'), sealed, 'for a'), undefined);
  for (const broken of [undefined, 5, '', 'AAAA', sealed.slice(0, -4)]) assert.equal(openText(key, broken, 'for a'), undefined);
});

test('SEC-MSG-003 AC-1: each side opens what the other sealed, and not its own', () => {
  const { dialer, acceptor } = shakeHands();
  assert.equal(acceptor.open(dialer.seal('x', 'c'), 'c'), 'x');
  assert.equal(dialer.open(acceptor.seal('x', 'c'), 'c'), 'x');
  assert.equal(dialer.open(dialer.seal('x', 'c'), 'c'), undefined);
});

test('SEC-MSG-003 AC-1: sealing leaves the caller\'s object alone, and a payload without a key as it is', () => {
  const { dialer, acceptor } = shakeHands();
  const plain = { text: 'hi', code: 'NOT_FOUND', key: '' };
  assert.deepEqual(sealSecrets(dialer, plain, 'c'), { payload: plain });
  const payload = { list: [{ token: 't1' }], key: 'k1' };
  const sealed = sealSecrets(dialer, payload, 'c');
  assert.deepEqual(payload, { list: [{ token: 't1' }], key: 'k1' });
  assert.deepEqual(sealed.payload, { list: [{ token: '' }], key: '' });
  const received = JSON.parse(JSON.stringify(sealed.payload)) as unknown;
  assert.equal(openSecrets(acceptor, received, sealed.sealed, 'c'), true);
  assert.deepEqual(received, payload);
});

test('SEC-MSG-003 AC-1: sealed keys that do not fit the payload are refused without an error', () => {
  const { dialer, acceptor } = shakeHands();
  const open = (secrets: unknown, payload: unknown) => openSecrets(acceptor, payload, dialer.seal(typeof secrets === 'string' ? secrets : JSON.stringify(secrets), 'c'), 'c');
  for (const secrets of ['not json', null, {}, [1], [[]], [[[], 'x']], [[['a'], 5]], [[['missing'], 'x']], [[['a', 'b'], 'x']], [[['__proto__', 'x'], 'y']], [[['constructor'], 'y']]]) {
    assert.equal(open(secrets, { a: '' }), false, JSON.stringify(secrets));
  }
  assert.equal(open([[['a'], 'x']], undefined), false);
  assert.equal(({} as Record<string, unknown>).x, undefined);
});

test('SEC-MSG-003 AC-6: both sides make the same new key, which the old key and the frames do not give', () => {
  const { answer, hello } = shakeHands();
  const offer = hello.welcome(bob, true)!;
  const { newKey } = answer.confirm(bob, offer.proof, true)!;
  assert.match(newKey!, /^[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(hello.proof.newKeyHash(), peerKeyHash(newKey!));
  assert.notEqual(shakeHands().hello.proof.newKeyHash().toString('hex'), peerKeyHash(newKey!).toString('hex'), 'another connection makes another key');
  assert.equal(answer.confirm(bob, hello.welcome(bob, false)!.proof, false)!.newKey, undefined);
  // Someone on the network can neither take the offer away nor make one.
  assert.equal(answer.confirm(bob, offer.proof, false), undefined);
  assert.equal(answer.confirm(bob, hello.welcome(bob, false)!.proof, true), undefined);
});
