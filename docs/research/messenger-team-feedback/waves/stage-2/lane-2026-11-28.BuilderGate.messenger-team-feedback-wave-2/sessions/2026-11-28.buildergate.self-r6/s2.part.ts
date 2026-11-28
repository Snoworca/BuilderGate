
// SCRATCH S2: while my request waits, the receiver pairs with my connection code instead; it is then my connected contact.
test('SCRATCH S2: a receiver that pairs by my connection code while my request waits shows as my connected contact, not as a waiting request', async () => {
  const { clock, alpha, zulu } = await roomGuestAndHost();
  assert.deepEqual(await zulu.net.addParticipantContact('alpha'), { ok: true, via: 'peer', state: 'pending' });
  const zuluCode = zulu.net.connectionCode();
  assert.ok(zuluCode.ok);
  console.log('S2 redeem', await alpha.net.redeemCode(zuluCode.code));
  await settleBoth(clock, alpha, zulu);
  console.log('S2 alpha links', JSON.stringify(alpha.settings().links.map((l) => [l.kind, l.name])), 'alpha view', JSON.stringify(alpha.net.contactsView()));
  console.log('S2 zulu holders', zulu.keys.contactNodes(), 'zulu inbound', JSON.stringify(statusOf(zulu.manager, 'alpha')), 'zulu view', JSON.stringify(zulu.net.contactsView()));
  assert.deepEqual([contactState(alpha, 'zulu'), contactState(zulu, 'alpha')], ['connected', 'connected']);
});
