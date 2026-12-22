// FR-SBOARD-006, FR-SBOARD-008: types a report into its recipient whole, as a notice, or later and together with others.
import type { HeldLines } from '../mainConversationDelivery.js';
import type { InputOutcome } from '../McpGatewayDeliveryResult.js';
import type { LeadInputMetrics } from './leadInputMetrics.js';
import { SEVERAL_SENDERS } from './leadInputMetrics.js';
import type { ProgressState } from './sessionMetaStore.js';
import { codePoints, oneLine, reportName, type SessionReportsStore } from './sessionReportsStore.js';

const RAW_LIMIT = 800;
const NOTICE_EXCERPT = 80;
const BATCH_IDS = 10;
const BATCH_STATES: readonly ProgressState[] = ['blocked', 'done', 'review', 'in_progress'];

/** One report on its way into a terminal. */
export interface ReportInput {
  id: number;
  recipient: string;
  sender: string;
  state: ProgressState | null;
  prompt: string;
  form: 'raw' | 'notice';
  text: string;
  /** What is typed without the board. */
  raw: string;
  submit: boolean;
}

export interface ReportQueueDeps {
  gatewayLines: GatewayLines;
  reports: SessionReportsStore;
  metrics: LeadInputMetrics;
  isOpen: (sessionKey: string) => boolean;
  /** Why nothing may be typed into the session now. */
  holdReasons: (sessionKey: string) => readonly string[];
  deliver: (sessionKey: string, text: string, submit: boolean) => Promise<InputOutcome>;
}

/** Short enough to be typed whole. */
export const isShort = (prompt: string): boolean => codePoints(prompt) <= RAW_LIMIT;

// @req FR-SBOARD-006 AC-2 AC-3
/** What is typed for a report; `raw` is the text of a short one, and of each one once the board is off. */
export function reportForm(id: number, state: ProgressState | null, tag: string | undefined, prompt: string, raw: string): Pick<ReportInput, 'form' | 'text' | 'raw'> {
  if (isShort(prompt)) return { form: 'raw', text: raw, raw };
  const name = reportName(id);
  const notice = `report ${name} · ${state ?? 'message'} · "${oneLine(prompt, NOTICE_EXCERPT)}…" — read it with buildergate.session.inbox {"action":"read","id":"${name}"}`;
  return { form: 'notice', text: tag ? `${tag} ${notice}` : notice, raw };
}

// @req FR-SBOARD-008 AC-4
function batchLine(items: readonly ReportInput[]): string {
  const counts = [...BATCH_STATES, null].map((state) => [items.filter((item) => item.state === state).length, state ?? 'messages'] as const);
  const shown = items.slice(0, BATCH_IDS).map((item) => reportName(item.id));
  if (items.length > BATCH_IDS) shown.push(`+${items.length - BATCH_IDS} more`);
  return `[BuilderGate inbox] reports ${items.length}: ${counts.filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`).join(', ')}`
    + ` — ${shown.join(', ')} — read with buildergate.session.inbox {"action":"list","status":"unread"}`;
}

const lineOf = (items: readonly ReportInput[]): string => (items.length === 1 ? items[0].text : batchLine(items));

const wholeText = (items: readonly ReportInput[]): string | null => (items.length > 0 ? items.map((item) => item.raw).join('\n\n') : null);

interface KeptLine {
  /** What the gateway was given. */
  line: string;
  items: readonly ReportInput[];
  /** Set once the board is off: what is typed instead, null when all was read. */
  whole?: string | null;
}

// @req FR-SBOARD-024 AC-6
/** What the gateway types later. It outlives the desk, which can be closed before that, and answers the gateway while there is none. */
export class GatewayLines implements HeldLines {
  private readonly kept = new Map<string, readonly KeptLine[]>();

  keep(sessionKey: string, line: KeptLine): void {
    this.kept.set(sessionKey, [...(this.kept.get(sessionKey) ?? []), line]);
  }

  find(sessionKey: string, line: string): KeptLine | undefined {
    return this.kept.get(sessionKey)?.find((one) => one.line === line);
  }

  take(sessionKey: string, line: string): readonly ReportInput[] {
    const found = this.find(sessionKey, line);
    const left = (this.kept.get(sessionKey) ?? []).filter((one) => one !== found);
    if (left.length > 0) this.kept.set(sessionKey, left);
    else this.kept.delete(sessionKey);
    return found?.items ?? [];
  }

  drop(sessionKey: string): void {
    this.kept.delete(sessionKey);
  }

  /** The inbox goes away: each line becomes the whole texts of its reports. */
  makeWhole(unread: (items: readonly ReportInput[]) => readonly ReportInput[]): void {
    for (const line of [...this.kept.values()].flat()) {
      if (line.whole !== undefined) continue;
      line.whole = wholeText(unread(line.items));
      line.items = [];
    }
  }

  textNow(sessionKey: string, line: string): string | null {
    const whole = this.find(sessionKey, line)?.whole;
    if (whole === undefined) return line;
    if (whole === null) this.take(sessionKey, line);
    return whole;
  }

  done(sessionKey: string, line: string): void {
    this.take(sessionKey, line);
  }
}

/** The inputs that wait for their recipient, in memory: after a restart the reports are still unread in the inbox. */
export class ReportQueue {
  private readonly waiting = new Map<string, readonly ReportInput[]>();
  private readonly flushing = new Map<string, Promise<void>>();
  private off = false;

  constructor(private readonly deps: ReportQueueDeps) {}

  // @req FR-SBOARD-008 AC-1
  /** What came earlier is typed first. */
  mustWait(sessionKey: string): boolean {
    return this.waiting.has(sessionKey) || this.deps.holdReasons(sessionKey).length > 0;
  }

  // @req FR-SBOARD-008 AC-2
  /** For a blocked report: only a busy agent takes a line now; a prompt would be answered by it and a shell would run it. */
  mustWaitBlocked(sessionKey: string): boolean {
    return this.deps.holdReasons(sessionKey).some((reason) => reason !== 'SESSION_BUSY');
  }

  hold(item: ReportInput): void {
    if (this.off) {
      void this.typeWhole(item);
      return;
    }
    this.waiting.set(item.recipient, [...(this.waiting.get(item.recipient) ?? []), item]);
  }

  // @req FR-SBOARD-008 AC-5
  drop(sessionKey: string): void {
    this.waiting.delete(sessionKey);
    this.deps.gatewayLines.drop(sessionKey);
  }

  // @req FR-SBOARD-024 AC-6
  /** The board is turned off: what waits is typed whole and once, the way a message goes without the board. */
  async handOut(): Promise<void> {
    this.off = true;
    this.deps.gatewayLines.makeWhole((items) => this.unread(items));
    await Promise.all([...this.waiting.keys()].map(async (sessionKey) => {
      await this.flushing.get(sessionKey);
      const items = this.unread(this.waiting.get(sessionKey) ?? []);
      this.waiting.delete(sessionKey);
      for (const item of items) await this.typeWhole(item);
    }));
  }

  private async typeWhole(item: ReportInput): Promise<void> {
    const outcome = await this.deps.deliver(item.recipient, item.raw, item.submit);
    if (outcome === 'typed') this.record([{ ...item, form: 'raw', text: item.raw }]);
  }

  // @req FR-SBOARD-008 AC-8
  /** Records what became of an input typed for one report. One without its Enter stays unread in the inbox and is not typed again. */
  settle(item: ReportInput, outcome: InputOutcome): 'raw' | 'notice' | 'held' {
    if (outcome === 'typed') {
      this.typed([item]);
      return item.form;
    }
    if (outcome === 'refused') this.hold(item);
    if (outcome === 'held') this.keepAtGateway(item.recipient, [item]);
    return 'held';
  }

  // @req FR-SBOARD-008 AC-6
  /** What the gateway types now for a line it kept back: null when all its reports were read meanwhile. */
  textNow(sessionKey: string, line: string): string | null {
    const kept = this.deps.gatewayLines.find(sessionKey, line);
    if (!kept || kept.whole !== undefined) return this.deps.gatewayLines.textNow(sessionKey, line);
    kept.items = this.unread(kept.items);
    if (kept.items.length > 0) return lineOf(kept.items);
    this.deps.gatewayLines.take(sessionKey, line);
    return null;
  }

  // @req FR-SBOARD-006 AC-8
  /** What became of a line the gateway had kept back. */
  gatewayDone(sessionKey: string, line: string, outcome: InputOutcome): void {
    const items = this.deps.gatewayLines.take(sessionKey, line);
    if (items.length === 0) return;
    if (outcome === 'typed') this.record(items);
    if (outcome === 'refused') items.forEach((item) => this.hold(item));
  }

  private keepAtGateway(sessionKey: string, items: readonly ReportInput[]): void {
    this.deps.gatewayLines.keep(sessionKey, this.off ? { line: lineOf(items), items: [], whole: wholeText(items) } : { line: lineOf(items), items });
  }

  /** A line that names the inbox is no use once the inbox is gone, so the whole texts follow it. */
  private typed(items: readonly ReportInput[]): void {
    this.record(items);
    if (this.off && lineOf(items) !== wholeText(items)) items.forEach((item) => void this.typeWhole(item));
  }

  private unread(items: readonly ReportInput[]): readonly ReportInput[] {
    return items.filter((item) => this.deps.reports.isUnread(item.id));
  }

  private record(items: readonly ReportInput[]): void {
    const [first] = items;
    const [form, sender] = items.length === 1 ? [first.form, first.sender] as const : ['batched', SEVERAL_SENDERS] as const;
    try {
      for (const item of items) this.deps.reports.delivered(item.id, form);
      this.deps.metrics.typed(first.recipient, sender, form, lineOf(items), items.map((item) => item.prompt));
    } catch (error) {
      // It is typed already: an error to the sender would make it send the same again.
      console.warn('[SessionBoard] could not record a typed report:', error);
    }
  }

  // @req FR-SBOARD-008 AC-3 AC-4 AC-5 AC-6
  flush(): void {
    for (const sessionKey of [...this.waiting.keys()]) {
      if (!this.deps.isOpen(sessionKey)) this.drop(sessionKey);
      else if (!this.flushing.has(sessionKey) && this.deps.holdReasons(sessionKey).length === 0) {
        this.flushing.set(sessionKey, this.flushOne(sessionKey)
          .catch((error) => console.warn('[SessionBoard] could not type the waiting reports:', error))
          .finally(() => this.flushing.delete(sessionKey)));
      }
    }
  }

  private async flushOne(sessionKey: string): Promise<void> {
    const items = this.unread(this.waiting.get(sessionKey)!);
    this.keepWaiting(sessionKey, items);
    if (items.length === 0) return;
    const outcome = await this.deps.deliver(sessionKey, lineOf(items), items.some((item) => item.submit));
    if (outcome === 'refused') return;
    this.keepWaiting(sessionKey, (this.waiting.get(sessionKey) ?? []).slice(items.length));
    if (outcome === 'typed') this.typed(items);
    if (outcome === 'held') this.keepAtGateway(sessionKey, items);
  }

  private keepWaiting(sessionKey: string, items: readonly ReportInput[]): void {
    if (items.length > 0) this.waiting.set(sessionKey, items);
    else this.waiting.delete(sessionKey);
  }
}
