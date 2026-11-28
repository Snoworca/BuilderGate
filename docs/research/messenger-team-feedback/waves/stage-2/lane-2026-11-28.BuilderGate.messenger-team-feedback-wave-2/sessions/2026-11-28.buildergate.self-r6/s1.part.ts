
// SCRATCH S1: the receiver converted its link with the issued key but cannot reconnect before my request's day is up.
test('SCRATCH S1: an issued key the receiver already saved on its converted link is not revoked when my request expires before it reconnects', async () => {
  const network0 = undefined;
  const { clock, alpha, zulu } = await roomGuestAndHost();
  assert.deepEqual(await zulu.net.addParticipantContact('alpha'), { ok: true, via: 'peer', state: 'pending' });
  // alpha accepts late in the request's day
  await clock.advance(23 * 3_600_000);
  const [card] = alpha.net.requestsView();
  assert.ok(card, 'card still there after 23h');
  // from now on alpha's new dials cannot reach zulu (alpha's PC sleeps right after accepting); the open connection stays
  NETWORKS.get(alpha)!.delete('10.0.0.2');
  assert.equal((await alpha.net.acceptRequest(card!.id)).ok, true, 'key fetched over the existing connection');
  assert.deepEqual(alpha.settings().links.map((l) => [l.kind, l.accessKey]), [['contact', 'zulu-key-2']]);
  console.log('S1 zulu view before expiry', JSON.stringify(zulu.net.contactsView()), 'holders', zulu.keys.contactNodes());
  await clock.advance(2 * 3_600_000);
  await zulu.net.tick();
  console.log('S1 zulu holders after expiry', zulu.keys.contactNodes(), 'view', JSON.stringify(zulu.net.contactsView()));
  // alpha wakes up
  NETWORKS.get(alpha)!.set('10.0.0.2', zulu);
  await settleBoth(clock, alpha, zulu);
  console.log('S1 after wake: alpha view', JSON.stringify(alpha.net.contactsView()), 'alpha link', JSON.stringify(statusOf(alpha.manager, 'zulu')), 'zulu view', JSON.stringify(zulu.net.contactsView()));
  assert.deepEqual([contactState(alpha, 'zulu'), contactState(zulu, 'alpha')], ['connected', 'connected'], 'the accepted contact connects on both sides');
});
