import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createHeadlessTerminalState,
  disposeHeadlessTerminal,
  resizeHeadlessTerminal,
  serializeHeadlessScreenRepair,
  writeHeadlessTerminal,
  type HeadlessTerminalState,
} from './headlessTerminal.js';

// Issue #474. The browser and the server replica consume one stream, so after a repair both must
// still reflow alike. `browser` stands in for the browser terminal: same engine, same options.

const COLS = 40;
const ROWS = 12;

function screenOf(state: HeadlessTerminalState): string {
  const buffer = state.terminal.buffer.active;
  const rows: string[] = [];
  for (let y = 0; y < buffer.length; y += 1) {
    const line = buffer.getLine(y);
    rows.push(`${line?.isWrapped ? '+' : '|'}${line?.translateToString(true) ?? ''}`);
  }
  while (rows.at(-1) === '|') rows.pop();
  return `${rows.join('\n')}\ncursor ${buffer.cursorX},${buffer.baseY + buffer.cursorY}`;
}

function backgroundsOf(state: HeadlessTerminalState, y: number): string {
  const line = state.terminal.buffer.active.getLine(y);
  const colors: number[] = [];
  for (let x = 0; x < state.terminal.cols; x += 1) colors.push(line?.getCell(x)?.getBgColor() ?? -2);
  return colors.join(',');
}

function looksOf(state: HeadlessTerminalState, y: number): string {
  const line = state.terminal.buffer.active.getLine(y);
  const looks: string[] = [];
  for (let x = 0; x < state.terminal.cols; x += 1) {
    const cell = line?.getCell(x);
    looks.push(`${cell?.getChars() || ' '}${cell?.isInverse() ? 'i' : ''}${cell?.isUnderline() ? 'u' : ''}${cell?.isStrikethrough() ? 's' : ''}${cell?.isOverline() ? 'o' : ''}`);
  }
  return looks.join('|');
}

async function withRepairedBrowser(
  stream: { before: string; browserOnly?: string; after?: string },
  check: (server: HeadlessTerminalState, browser: HeadlessTerminalState) => void,
  cols = COLS,
): Promise<void> {
  const size = { cols, rows: ROWS, scrollbackLines: 100 };
  const server = createHeadlessTerminalState(size);
  const browser = createHeadlessTerminalState(size);
  try {
    await writeHeadlessTerminal(server, stream.before);
    await writeHeadlessTerminal(browser, stream.before + (stream.browserOnly ?? ''));
    const repair = serializeHeadlessScreenRepair(server, { cols, rows: ROWS, bufferType: 'normal' }, 65536);
    assert.equal(repair.ok, true);
    if (!repair.ok) return;
    await writeHeadlessTerminal(browser, repair.payload.ansiPatch);
    for (const state of [server, browser]) await writeHeadlessTerminal(state, stream.after ?? '');
    check(server, browser);
  } finally {
    disposeHeadlessTerminal(server);
    disposeHeadlessTerminal(browser);
  }
}

for (const cols of [28, 60]) {
  test(`REL-BGSTAB-041 AC-4 rows a repair wrote reflow like the server's when the width becomes ${cols}`, async () => {
    await withRepairedBrowser({ before: 'one\r\n$ ', after: 'echo\r\naa\r\nbb\r\n$ ' }, (server, browser) => {
      for (const state of [server, browser]) resizeHeadlessTerminal(state, cols, ROWS);
      assert.equal(screenOf(server), '|one\n|$ echo\n|aa\n|bb\n|$ \ncursor 2,4');
      assert.equal(screenOf(browser), screenOf(server));
    });
  });

  test(`REL-BGSTAB-041 AC-5 a line wrapped before a repair is still one line when the width becomes ${cols}`, async () => {
    const wrapped = `${'abcdefghij'.repeat(5)}\r\n$ `;
    await withRepairedBrowser({ before: wrapped }, (server, browser) => {
      assert.equal(screenOf(server).includes('\n+'), true);
      for (const state of [server, browser]) resizeHeadlessTerminal(state, cols, ROWS);
      assert.equal(screenOf(browser), screenOf(server));
    });
  });
}

test('REL-BGSTAB-041 AC-4 a repair keeps a background that reaches the end of the row, and gaps between words', async () => {
  const before = '\x1b[44m\x1b[K bar \x1b[0m\r\nleft\x1b[20Gright\r\n\x1b[41m\x1b[2K\x1b[0m\r\n$ ';
  await withRepairedBrowser({ before, browserOnly: '\x1b[1;1Hgarbage\x1b[2;8Hgarbage' }, (server, browser) => {
    for (const y of [0, 1, 2, 3]) assert.equal(backgroundsOf(browser, y), backgroundsOf(server, y));
    assert.equal(backgroundsOf(server, 0), Array(COLS).fill(4).join(','));
    assert.equal(screenOf(browser), screenOf(server));
  });
});

test('REL-BGSTAB-041 AC-4 a repair that lands while a colour is on leaves blank cells uncoloured', async () => {
  await withRepairedBrowser({ before: 'one\r\n$ ', browserOnly: '\x1b[41m' }, (server, browser) => {
    for (const y of [0, 1, 5]) assert.equal(backgroundsOf(browser, y), backgroundsOf(server, y));
  });
});

test('REL-BGSTAB-041 AC-5 a repair removes what the browser had in the blank cells of a wrapped line', async () => {
  const before = `${'abcdefghij'.repeat(4)}ab\x1b[8Gcd\r\n$ `;
  await withRepairedBrowser({ before, browserOnly: '\x1b[2;4Hstale\x1b[2;20Hstale\x1b[3;3H' }, (server, browser) => {
    assert.equal(screenOf(browser), screenOf(server));
  });
});

test('REL-BGSTAB-041 AC-5 a repair separates rows only the browser had joined', async () => {
  const browserOnly = `\r\n${'stale'.repeat(10)}\x1b[3;3H`;
  await withRepairedBrowser({ before: 'one\r\ntwo\r\n$ \r\nthree\r\nfour', browserOnly: `\x1b[3;1H${browserOnly}` }, (server, browser) => {
    assert.equal(screenOf(browser), screenOf(server));
  });
});

for (const [name, sgr] of [['inverse', 7], ['underline', 4], ['strikethrough', 9], ['overline', 53]] as const) {
  test(`REL-BGSTAB-041 AC-4 a repair keeps ${name} on the blank cell left where a wide character wrapped`, async () => {
    await withRepairedBrowser({ before: `\x1b[${sgr}mabc${'한글'.repeat(6)}\x1b[0m\r\n$ ` }, (server, browser) => {
      assert.match(looksOf(server, 0), / [iuso]$/);
      for (const y of [0, 1, 2]) assert.equal(looksOf(browser, y), looksOf(server, y));
    }, 20);
  });
}

test('REL-BGSTAB-041 AC-4 a full inverse row reflows like the server\'s after a repair', async () => {
  await withRepairedBrowser({ before: `\x1b[7m${'bar'.padEnd(COLS)}\x1b[0m\r\nplain\r\n$ ` }, (server, browser) => {
    for (const state of [server, browser]) resizeHeadlessTerminal(state, 28, ROWS);
    assert.equal(screenOf(browser), screenOf(server));
    for (const y of [0, 1, 2, 3]) assert.equal(looksOf(browser, y), looksOf(server, y));
  });
});

test('REL-BGSTAB-041 AC-4 a repair keeps a character written over the second cell of the last wide one', async () => {
  await withRepairedBrowser({ before: `\x1b[?7l${'한글'.repeat(5)}x\r\n$ ` }, (server, browser) => {
    assert.match(looksOf(server, 0), /글\|x$/);
    assert.equal(looksOf(browser, 0), looksOf(server, 0));
  }, 20);
});

test('REL-BGSTAB-041 AC-4 a repair keeps the last wide character of a row written with autowrap off', async () => {
  await withRepairedBrowser({ before: `\x1b[?7l${'한글'.repeat(8)}\r\n$ ` }, (server, browser) => {
    assert.equal(screenOf(server).startsWith(`|${'한글'.repeat(5)}`), true);
    assert.equal(screenOf(browser), screenOf(server));
  }, 20);
});
