// FR-SBOARD-004: the usage limit notice of Claude Code, read off the bottom rows of a stopped session's screen.

export interface LimitNotice {
  /** The notice as printed, on one line. */
  text: string;
  /** The agent waits for the reset and goes on by itself. */
  continues: boolean;
}

const RESETS = '((?:[A-Z][a-z]{2} \\d{1,2}, (?:\\d{4}, )?)?\\d{1,2}(?::\\d{2})?[ap]m)(?: \\(([\\w/+-]+)\\))?';
const RESET_TIME = new RegExp(`resets ${RESETS}`, 'u');
// The notice hangs under a turn (⎿, drawn as └ or L where Claude Code sees no Unicode) or stands under the composer (⚠).
// An answer that quotes it is led by ● or by nothing.
const NOTICE_LEAD = /^\s*[⎿└L⚠]\s+(?:You['’]ve hit your\b|Usage limit reached\b)/u;
const NOTICE = new RegExp(`(?:You['’]ve hit your (?:[\\w'’-]+ ){0,4}?limit|Usage limit reached)(?: · (?:limit )?resets ${RESETS})?`, 'u');
const CONTINUES = /\b(?:Continuing|continue) automatically\b/u;
const COMPOSER_RULE = /^\s*─{3,}/u;
const NEW_ENTRY = /^\s{0,3}(?:[❯›●⏺⎿└]|>(?!>))\s*\S/u;
/** A phone-width screen breaks the notice over this many rows at most. */
const NOTICE_ROWS = 4;

function isLastEntry(rows: readonly string[], start: number): boolean {
  const after = rows.slice(start + 1);
  const composer = after.findIndex((row) => COMPOSER_RULE.test(row));
  return !(composer < 0 ? after : after.slice(0, composer)).some((row) => NEW_ENTRY.test(row));
}

// @req FR-SBOARD-004 AC-1 AC-2
export function readLimitNotice(screen: string): LimitNotice | null {
  const rows = screen.split('\n');
  const notices = rows.flatMap((row, start) => {
    const text = NOTICE_LEAD.test(row) && isLastEntry(rows, start)
      ? NOTICE.exec(rows.slice(start, start + NOTICE_ROWS).join(' ').replace(/\s+/gu, ' '))?.[0]
      : undefined;
    return text === undefined ? [] : [{ text, start }];
  });
  // The row under the composer may leave out the time that the notice above it names.
  const notice = [...notices].reverse().find(({ text }) => RESET_TIME.test(text)) ?? notices.at(-1);
  if (notice === undefined) return null;
  return { text: notice.text, continues: rows.slice(notice.start).some((row) => CONTINUES.test(row)) };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_MS = 86_400_000;

/** The wall clock of a zone at a moment, written as if it were UTC. */
function wallClock(ms: number, timeZone: string | undefined): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    ...(timeZone === undefined ? {} : { timeZone }), hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(ms));
  const of = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(of('year'), of('month') - 1, of('day'), of('hour'), of('minute'), of('second'));
}

function momentOf(wall: number, timeZone: string | undefined): number {
  const guess = wall - (wallClock(wall, timeZone) - wall);
  return guess - (wallClock(guess, timeZone) - wall);
}

// @req FR-SBOARD-004 AC-3
/** When the limit of a notice resets, for a session that stopped at `from`; null when it does not say. */
export function limitResetAt(text: string, from: Date): Date | null {
  const found = RESET_TIME.exec(text);
  if (!found) return null;
  const [, when, timeZone] = found;
  const [, month, day, statedYear, hour, minute, half] = /^(?:([A-Z][a-z]{2}) (\d+), (?:(\d{4}), )?)?(\d+)(?::(\d+))?([ap])m$/u.exec(when)!;
  const time = ((Number(hour) % 12 + (half === 'p' ? 12 : 0)) * 60 + Number(minute ?? 0)) * 60_000;
  const fromMs = from.getTime();
  try {
    const wallNow = wallClock(fromMs, timeZone);
    if (month === undefined) {
      const today = momentOf(wallNow - wallNow % DAY_MS + time, timeZone);
      return new Date(today > fromMs ? today : momentOf(wallNow - wallNow % DAY_MS + DAY_MS + time, timeZone));
    }
    const monthIndex = MONTHS.indexOf(month);
    if (monthIndex < 0) return null;
    // Without a year in the notice, a reset that has passed stays in the past, one in January is next year's.
    const year = new Date(wallNow).getUTCFullYear();
    const near = (statedYear === undefined ? [year - 1, year, year + 1] : [Number(statedYear)]).map((y) => momentOf(Date.UTC(y, monthIndex, Number(day)) + time, timeZone));
    return new Date(near.reduce((best, ms) => (Math.abs(ms - fromMs) < Math.abs(best - fromMs) ? ms : best)));
  } catch {
    // A zone this computer does not know.
    return null;
  }
}
