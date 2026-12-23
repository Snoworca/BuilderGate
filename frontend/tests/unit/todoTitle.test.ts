// FR-TODO-011: which parts of a to-do title are links.
import './i18nTestSetup.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TodoItem } from '../../src/components/Todo/todoModel.ts';
import { todoDeleteMessage } from '../../src/components/Todo/todoRowMenu.ts';
import { todoPlainTitle, todoTitleParts } from '../../src/components/Todo/todoTitle.ts';

/** Links as <text|address>, the rest as written. */
const shown = (title: string) => todoTitleParts(title).map((part) => (part.href === undefined ? part.text : `<${part.text}|${part.href}>`)).join('');

test('FR-TODO-011 AC-1: [text](http or https address) is a link; several fit in one title, and an address may hold one pair of parentheses', () => {
  assert.equal(shown('See [#473](https://github.com/a/b/issues/473) now'), 'See <#473|https://github.com/a/b/issues/473> now');
  assert.equal(shown('[a](http://a.io)[b](HTTPS://b.io/x?y=1#z)'), '<a|http://a.io><b|HTTPS://b.io/x?y=1#z>');
  assert.equal(shown('[wiki](https://en.wikipedia.org/wiki/Pipe_(computing)) end'), '<wiki|https://en.wikipedia.org/wiki/Pipe_(computing)> end');
  assert.equal(shown('([한글 문서](https://예시.한국/문서))'), '(<한글 문서|https://예시.한국/문서>)');
});

test('FR-TODO-011 AC-1: other markdown, images, bare addresses and broken forms stay as typed', () => {
  for (const title of [
    '**bold** `code` # head', '![shot](https://a.io/x.png)', 'https://a.io', '[a]', '[a](', '[a](https://a.io', '[](https://a.io)', '[ ](https://a.io)',
    '[a] (https://a.io)', '[a](https://a.io "title")', '[a](https://a.io/x(y)', '[a](/relative)', '[a](a.io)', '[a](https://)', '[a](<https://a.io>)', '',
  ]) assert.equal(shown(title), title, title);
  assert.equal(shown('[**b**](https://a.io)'), '<**b**|https://a.io>');
  assert.equal(shown('[x [b](https://x.io)](https://y.io)'), '[x <b|https://x.io>](https://y.io)', 'the inner one only');
});

test('FR-TODO-011 AC-2: only http and https make a link, and none with user information', () => {
  for (const title of [
    '[a](javascript:alert)', '[a](JavaScript:alert)', '[a](data:text/html,x)', '[a](file:///etc/passwd)', '[a](mailto:a@b.c)', '[a](//a.io)',
    '[github.com](https://github.com@evil.io)', '[a](https://user:pw@a.io)', '[a](https:a.io)', '[a](java\tscript:alert)',
  ]) assert.equal(shown(title), title, title);
  assert.equal(shown('<b>[a](https://a.io/@me)</b><script>'), '<b><a|https://a.io/@me></b><script>', 'an @ in the path is no user information');
});

test('FR-TODO-011 AC-1: a long hostile title is read at once', () => {
  const start = Date.now();
  for (const title of ['['.repeat(500), '[a]('.repeat(125), `[a](https://${'('.repeat(480)}`, `[a](https://${'(a)'.repeat(160)}`, `[a](https://${'a'.repeat(480)} `]) assert.equal(shown(title), title);
  assert.ok(Date.now() - start < 200);
});

test('FR-TODO-011 AC-5: the plain title and the delete question leave the link syntax out', () => {
  assert.equal(todoPlainTitle('See [#473](https://a.io) and [b](javascript:x)'), 'See #473 and [b](javascript:x)');
  const item: TodoItem = { id: 7, parentId: null, title: 'See [#473](https://a.io)', detail: '', done: false, inProgress: false, createdAt: '', updatedAt: '' };
  for (const message of [todoDeleteMessage(item, 0), todoDeleteMessage(item, 2)]) {
    assert.equal(message.includes('See #473'), true, message);
    assert.equal(message.includes('https://'), false, message);
  }
});
