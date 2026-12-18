// FR-MEM-017 (the analyzer shared by items and queries) and FR-MEM-020 AC-2 (the basic analyzer).
// Kiwi itself is replaced by a tokenizer that answers fixed morphemes, so these tests need no model;
// searchKiwi.test.ts runs the same rules against the real Kiwi.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASIC_ANALYZER_ID,
  KIWI_ANALYZER_ID,
  basicAnalyzer,
  createKiwiAnalyzer,
  toQueryTerms,
  type KoreanTokenizer,
  type SearchAnalyzer,
} from './searchAnalyzer.js';

/** A tokenizer that records what it was given and answers the morphemes of a fixed table. */
function fakeKiwi(table: Record<string, Array<[string, string]>> = {}): KoreanTokenizer & { seen: string[] } {
  const seen: string[] = [];
  const tokenize = ((text: string) => {
    seen.push(text);
    const key = text.trim().replace(/\s+/g, ' ');
    return (table[key] ?? []).map(([str, tag]) => ({ str, tag }));
  }) as unknown as KoreanTokenizer & { seen: string[] };
  tokenize.seen = seen;
  return tokenize;
}

test('FR-MEM-017 AC-1: NFD and NFC input give the same terms', () => {
  const nfc = '포트는';
  const nfd = nfc.normalize('NFD');
  assert.notEqual(nfc, nfd);
  assert.deepEqual(basicAnalyzer.analyze(nfd), basicAnalyzer.analyze(nfc));
  const kiwi = fakeKiwi({ '포트는': [['포트', 'NNG'], ['는', 'JX']] });
  const analyzer = createKiwiAnalyzer(kiwi);
  assert.deepEqual(analyzer.analyze(nfd), ['포트']);
  assert.ok(kiwi.seen.every((text) => text === text.normalize('NFC')), 'Kiwi only ever sees NFC text');
});

test('FR-MEM-017 AC-2: identifiers are split at dots, underscores, hyphens, camelCase and letter-digit boundaries', () => {
  const kiwi = fakeKiwi();
  const analyzer = createKiwiAnalyzer(kiwi);
  assert.deepEqual(analyzer.analyze('FR-MEM-003'), ['fr-mem-003', 'fr', 'mem', '003']);
  assert.deepEqual(analyzer.analyze('leadSessionKey'), ['leadsessionkey', 'lead', 'session', 'kei']);
  assert.deepEqual(analyzer.analyze('snake_case_name'), ['snake_case_name', 'snake', 'case', 'name']);
  assert.deepEqual(analyzer.analyze('ac3'), ['ac3', 'ac', '3']);
  assert.deepEqual(kiwi.seen, [], 'identifiers never reach Kiwi');
});

test('FR-MEM-017 AC-3: English parts are lowercased and Porter-stemmed; whole identifiers are only lowercased', () => {
  const analyzer = createKiwiAnalyzer(fakeKiwi());
  for (const word of ['deploys', 'deploying', 'deploy', 'DEPLOY']) assert.deepEqual(analyzer.analyze(word), ['deploi'], word);
  assert.deepEqual(analyzer.analyze('buildergate.memory.recall'), ['buildergate.memory.recall', 'builderg', 'memori', 'recal']);
  assert.deepEqual(analyzer.analyze('Node22'), ['node22', 'node', '22']);
  assert.deepEqual(analyzer.analyze('v2'), ['v2', 'v', '2']);
});

test('FR-MEM-017 AC-4: a particle right after an identifier, or one space after it, is dropped only before a boundary', () => {
  const kiwi = fakeKiwi({ '호출': [['호출', 'NNG']], '실행': [['실행', 'NNG']], '도구': [['도구', 'NNG']] });
  const analyzer = createKiwiAnalyzer(kiwi);
  assert.deepEqual(analyzer.analyze('buildergate.memory.recall 을 호출'), ['buildergate.memory.recall', 'builderg', 'memori', 'recal', '호출']);
  assert.deepEqual(analyzer.analyze('metasploit을 실행'), ['metasploit', '실행']);
  assert.deepEqual(analyzer.analyze('stop.bat 은.'), ['stop.bat', 'stop', 'bat']);
  assert.deepEqual(analyzer.analyze('API도구'), ['api', '도구']);
  assert.ok(kiwi.seen.some((text) => text.includes('도구')), '"도구" after an identifier is not a particle and goes to Kiwi');
  assert.ok(!kiwi.seen.some((text) => /을|은/.test(text)), 'the dropped particles never reach Kiwi');
});

test('FR-MEM-017 AC-4: the particle list is the one the requirement names', async () => {
  const { PARTICLES } = await import('./searchAnalyzer.js');
  assert.deepEqual([...PARTICLES].sort(), ['은', '는', '이', '가', '을', '를', '의', '에', '로', '으로', '와', '과', '도', '만', '랑', '나',
    '에서', '에게', '한테', '까지', '부터', '처럼', '보다', '이나', '이랑', '이고', '이며', '이다', '이라', '라고', '로서', '로써',
    '으로서', '으로써', '에게서', '이라고', '이라는', '이라면'].sort());
});

test('FR-MEM-018 AC-9: a word that is only a particle never reaches Kiwi (Kiwi reads a lone 를 as 르/NNG)', () => {
  const kiwi = fakeKiwi({ '를': [['르', 'NNG'], ['ᆯ', 'JKO']], '"설정"': [['"', 'SS'], ['설정', 'NNG'], ['"', 'SS']] });
  const analyzer = createKiwiAnalyzer(kiwi);
  assert.deepEqual(analyzer.analyze('를'), []);
  assert.deepEqual(analyzer.analyze('  을 !!! 를.'), []);
  assert.deepEqual(analyzer.analyze('"설정" 을'), ['설정']);
  assert.ok(!kiwi.seen.some((text) => /[를을]/.test(text)), kiwi.seen.join('|'));
  assert.deepEqual(basicAnalyzer.analyze('를'), []);
});

test('FR-MEM-017 AC-5: only noun, numeral, root, verb and adjective stems of Kiwi are kept; 하 and 되 are dropped', () => {
  const kiwi = fakeKiwi({
    '포트는 바꿨다': [['포트', 'NNG'], ['는', 'JX'], ['바꾸', 'VV'], ['었', 'EP'], ['다', 'EF']],
    '배포 절차를 정리했다': [['배포', 'NNG'], ['절차', 'NNG'], ['를', 'JKO'], ['정리', 'NNG'], ['하', 'XSV'], ['었', 'EP'], ['다', 'EF']],
    '그것은 서울 셋 수 있다 예쁘다 漢字 착하다 되다 하다': [['그것', 'NP'], ['은', 'JX'], ['서울', 'NNP'], ['셋', 'NR'], ['수', 'NNB'], ['있', 'VX'],
      ['다', 'EF'], ['예쁘', 'VA'], ['다', 'EF'], ['漢字', 'SH'], ['착', 'XR'], ['하', 'XSA'], ['다', 'EF'], ['되', 'VV'], ['다', 'EF'], ['하', 'VV'],
      ['다', 'EF'], ['이', 'VCP'], ['아니', 'VCN'], ['!', 'SF'], ['새', 'XPN']],
  });
  const analyzer = createKiwiAnalyzer(kiwi);
  assert.deepEqual(analyzer.analyze('포트는 2222 로 바꿨다'), ['2222', '포트', '바꾸']);
  assert.deepEqual(analyzer.analyze('배포 절차를 정리했다'), ['배포', '절차', '정리']);
  assert.deepEqual(analyzer.analyze('그것은 서울 셋 수 있다 예쁘다 漢字 착하다 되다 하다'), ['서울', '셋', '예쁘', '漢字', '착']);
});

test('FR-MEM-017 AC-6: terms are lowercase and cut at 64 characters; query terms are deduplicated and capped at 32', () => {
  const long = 'a'.repeat(70);
  const [term] = basicAnalyzer.analyze(long.toUpperCase());
  assert.equal(term, stemOfLongA());
  assert.ok(term.length <= 64);
  const many = Array.from({ length: 40 }, (_, i) => `t${i}`);
  assert.deepEqual(toQueryTerms([...many, 't0', 't1']), many.slice(0, 32));
  assert.deepEqual(toQueryTerms(['x', 'x', 'y']), ['x', 'y']);
  // An item keeps every occurrence, in order.
  assert.deepEqual(basicAnalyzer.analyze('deploy deploys'), ['deploi', 'deploi']);
});

function stemOfLongA(): string {
  return 'a'.repeat(64);
}

test('FR-MEM-017 AC-7: every analyzer has a version id', () => {
  // Version 2: words outside Hangul, Han and ASCII, and adverbs, became terms (#300 review H-1).
  assert.equal(KIWI_ANALYZER_ID, 'kiwi-0.25.0/2');
  assert.equal(BASIC_ANALYZER_ID, 'basic/2');
  assert.equal(createKiwiAnalyzer(fakeKiwi()).id, KIWI_ANALYZER_ID);
  assert.equal(createKiwiAnalyzer(fakeKiwi()).kind, 'kiwi');
  assert.equal(basicAnalyzer.id, BASIC_ANALYZER_ID);
  assert.equal(basicAnalyzer.kind, 'basic');
});

test('FR-MEM-020 AC-2: the basic analyzer strips one trailing particle, longest first, and keeps endings', () => {
  // #300 review L-1: the word before and after the particle is taken off are both terms.
  assert.deepEqual(basicAnalyzer.analyze('포트를'), ['포트를', '포트']);
  assert.deepEqual(basicAnalyzer.analyze('워크스페이스를 만들었습니다'), ['워크스페이스를', '워크스페이스', '만들었습니다']);
  assert.deepEqual(basicAnalyzer.analyze('서버에서'), ['서버에서', '서버']);
  assert.deepEqual(basicAnalyzer.analyze('설정으로써'), ['설정으로써', '설정']);
  assert.deepEqual(basicAnalyzer.analyze('가'), [], 'FR-MEM-018 AC-9: a word that is only a particle is no term');
  assert.deepEqual(basicAnalyzer.analyze('leadSessionKey 를 registry 에 남긴다'), ['leadsessionkey', 'lead', 'session', 'kei', 'registri', '남긴다']);
  assert.deepEqual(basicAnalyzer.analyze('!!!'), []);
});

const sorted = (terms: string[]) => [...terms].sort();

test('FR-MEM-017 AC-8: words in other scripts are lowercase terms, never sent to Kiwi', () => {
  const kiwi = fakeKiwi({ '메뉴': [['메뉴', 'NNG']], '見': [['見', 'SH']] });
  const analyzer = createKiwiAnalyzer(kiwi);
  for (const each of [analyzer, basicAnalyzer]) {
    assert.deepEqual(sorted(each.analyze('Привет мир: сервер упал')), sorted(['привет', 'мир', 'сервер', 'упал']), each.id);
    assert.deepEqual(sorted(each.analyze('Ελληνικά δοκιμή')), sorted(['ελληνικά', 'δοκιμή']), each.id);
    assert.deepEqual(sorted(each.analyze('café au lait 메뉴')), sorted(['café', 'au', 'lait', '메뉴']), each.id);
    const japanese = each.analyze('サーバーのログを見る');
    for (const term of ['サーバー', 'ログ', '見']) assert.ok(japanese.includes(term), `${each.id}: ${term} in ${japanese.join(' ')}`);
  }
  assert.ok(!kiwi.seen.some((text) => /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Katakana}é]/u.test(text)), kiwi.seen.join('|'));
  assert.ok(kiwi.seen.some((text) => text.includes('見')), 'Han still goes to Kiwi');
});

test('FR-MEM-017 AC-5: Kiwi adverbs and foreign words it tags SL or SW are kept; bare symbols are not', () => {
  const kiwi = fakeKiwi({ '빨리 끝내야 한다 ★ ㅋㅋ': [['빨리', 'MAG'], ['끝내', 'VV'], ['어야', 'EC'], ['하', 'VX'], ['ᆫ다', 'EF'], ['★', 'SW'], ['ㅋㅋ', 'SW']] });
  assert.deepEqual(createKiwiAnalyzer(kiwi).analyze('빨리 끝내야 한다 ★ ㅋㅋ'), ['빨리', '끝내', 'ㅋㅋ']);
  const foreign = fakeKiwi({ 'x': [['Ünïcode', 'SL'], ['→', 'SW']] });
  assert.deepEqual(createKiwiAnalyzer((text) => foreign('x')).analyze('가나'), ['ünïcode']);
});

test('FR-MEM-020 AC-2: the basic analyzer finds 회의 and 회의를 with either query', () => {
  const query = new Set(basicAnalyzer.analyze('회의'));
  for (const content of ['회의', '회의를 했다']) {
    assert.ok(basicAnalyzer.analyze(content).some((term) => query.has(term)), content);
  }
});

/** A tokenizer that answers each Hangul run as one noun at its UTF-16 position in the text it was given, as Kiwi does. */
function positionedKiwi(): KoreanTokenizer {
  return ((text: string) => [...text.matchAll(/[가-힣]+/g)].map((m) => ({ str: m[0], tag: 'NNG', position: m.index ?? 0 }))) as unknown as KoreanTokenizer;
}
const queryTermsOf = (analyzer: SearchAnalyzer, query: string): Set<string> => new Set(toQueryTerms(analyzer.analyze(query)));

test('FR-DEC-024 AC-1 FR-MEM-017: firstTermAt is the UTF-16 offset, in the text in NFC, of the earliest term of the text that is a query term', () => {
  for (const analyzer of [createKiwiAnalyzer(positionedKiwi()), basicAnalyzer]) {
    const at = (text: string, query: string): number | null => analyzer.firstTermAt(text, queryTermsOf(analyzer, query));
    const english = 'Many students joined. \u{1F600} Later we study the cache.';
    assert.equal(at(english, 'studies'), english.indexOf('study'), analyzer.kind + ': an English stem (studies is study, not students)');
    const identifier = 'We restore things; the backupStore keeps them.';
    assert.equal(at(identifier, 'store'), identifier.indexOf('Store'), analyzer.kind + ': an identifier part');
    const foreign = 'один привет мир';
    assert.equal(at(foreign, 'Привет'), foreign.indexOf('привет'), analyzer.kind + ': a word in another script');
    const korean = '\u{1F600} 회의 다음에 결정 회의';
    assert.equal(at(korean, '결정'), korean.indexOf('결정'), analyzer.kind + ': a Korean word after an astral code point');
    assert.equal(at('store then cache', 'cache store'), 0, analyzer.kind + ': the earliest query term wins');
    assert.equal(at('nothing to see', 'store'), null, analyzer.kind + ': no term of the text is a query term');
    assert.equal(at('x 결정'.normalize('NFD'), '결정'), 2, analyzer.kind + ': a text in NFD is counted in NFC');
  }
});

test('FR-DEC-024 AC-1 FR-MEM-017: firstTermAt reads the same terms analyze gives, so the terms it offers are those of analyze', () => {
  const kiwi = createKiwiAnalyzer(positionedKiwi());
  const text = 'один API호출 backup_store 회의를 studies';
  for (const analyzer of [kiwi, basicAnalyzer]) {
    for (const term of analyzer.analyze(text)) {
      assert.equal(analyzer.firstTermAt(text, new Set([term])) !== null, true, analyzer.kind + ': ' + term + ' has an offset');
    }
  }
});
