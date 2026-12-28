// SEC-BGSTAB-013 (#519): a value is written into the text of a JSON5 file however the file is laid out.
import assert from 'node:assert/strict';
import test from 'node:test';
import JSON5 from 'json5';
import { json5Members, removeJson5Member, setJson5Value } from './json5Text.js';

const cases: Array<[what: string, text: string, path: string[], expected: string]> = [
  ['a value in a one-line block', '{ auth: { password: "a", jwtSecret: "" }, }', ['auth', 'jwtSecret'], '{ auth: { password: "a", jwtSecret: "x" }, }'],
  ['a new key in a one-line block', '{\n  auth: { password: "a" }\n}', ['auth', 'jwtSecret'], '{\n  auth: { password: "a", jwtSecret: "x" }\n}'],
  ['a new key after a trailing comma', '{ auth: { password: "a", } }', ['auth', 'jwtSecret'], '{ auth: { password: "a", jwtSecret: "x", } }'],
  ['a new key in an empty block', '{ auth: {} }', ['auth', 'jwtSecret'], '{ auth: { jwtSecret: "x" } }'],
  ['a last line without a comma, and its comment', '{\n  auth: {\n    password: "a" // it, { is }\n  }\n}\n', ['auth', 'jwtSecret'], '{\n  auth: {\n    password: "a", // it, { is }\n    jwtSecret: "x",\n  }\n}\n'],
  ['quoted keys', '{\n  "auth": {\n    "jwtSecret": ""\n  }\n}', ['auth', 'jwtSecret'], '{\n  "auth": {\n    "jwtSecret": "x"\n  }\n}'],
  ['a missing block', '{\r\n  pty: {},\r\n}\r\n', ['auth', 'jwtSecret'], '{\r\n  pty: {},\r\n  auth: {\r\n    jwtSecret: "x",\r\n  },\r\n}\r\n'],
  ['a missing block of a file on one line', '{pty:{}}', ['auth', 'jwtSecret'], '{pty:{}, auth: { jwtSecret: "x" }}'],
  ['the last of two blocks, which is the one read', '{ auth: { a: 1 }, auth: { b: 2 } }', ['auth', 'b'], '{ auth: { a: 1 }, auth: { b: "x" } }'],
  ['a value that is no block', '{ auth: null }', ['auth', 'jwtSecret'], '{ auth: { jwtSecret: "x" } }'],
  ['braces, quotes and names inside strings, comments and arrays', '{ /* auth: { */ a: ["}", \'it\\\'s {\', { auth: 1 }], // jwtSecret: 1\n auth: { jwtSecret: +1.5e3 } }', ['auth', 'jwtSecret'], '{ /* auth: { */ a: ["}", \'it\\\'s {\', { auth: 1 }], // jwtSecret: 1\n auth: { jwtSecret: "x" } }'],
];

for (const [what, text, path, expected] of cases) {
  test(`SEC-BGSTAB-013: ${what}`, () => {
    const written = setJson5Value(text, path, '"x"');
    assert.equal(written, expected);
    assert.equal(JSON5.parse<Record<string, Record<string, unknown>>>(written)[path[0]][path[1]], 'x');
  });
}

test('SEC-BGSTAB-013: a member is removed with its comma, and with its lines when it has them alone', () => {
  const removals: Array<[text: string, index: number, expected: string]> = [
    ['{\r\n  a: 1,\r\n  b: {\r\n    c: 2,\r\n  },\r\n  d: 3,\r\n}', 1, '{\r\n  a: 1,\r\n  d: 3,\r\n}'],
    ['{\n  a: 1,\n  b: 2 // two\n}', 1, '{\n  a: 1,\n   // two\n}'],
    ['{ a: 1, b: 2 }', 1, '{ a: 1,  }'],
    ['{a:1,b:2}', 0, '{b:2}'],
  ];
  for (const [text, index, expected] of removals) {
    const removed = removeJson5Member(text, json5Members(text)[index]);
    assert.equal(removed, expected);
    JSON5.parse(removed);
  }
});
