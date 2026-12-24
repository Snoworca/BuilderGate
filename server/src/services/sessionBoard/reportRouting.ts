// FR-SBOARD-006, FR-SBOARD-008: types a report into its recipient whole, as a notice, or later and together with others.
import type { HeldLines } from '../mainConversationDelivery.js';
import type { InputOutcome } from '../McpGatewayDeliveryResult.js';
import type { AgentPresence } from './agentPresence.js';
import type { LeadInputMetrics } from './leadInputMetrics.js';
import { SEVERAL_SENDERS } from './leadInputMetrics.js';
import type { ProgressState } from './sessionMetaStore.js';
import { codePoints, oneLine, reportName, type SessionReportsStore } from './sessionReportsStore.js';

const RAW_LIMIT = 800;
const NOTICE_EXCERPT = 80;
const BATCH_IDS = 10;
// The longest wait for an Enter is 10 s: a line that ends just after the board is turned off and the whole text behind it both fit.
const HAND_OUT_LIMIT_MS = 30_000;
const AGENT_LOOK_MS = 500;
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
  /** Whether an agent is in the session now. */
  agentForTyping: (sessionKey: string) => AgentPresence;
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
const wholeText = (items: readonly ReportInput[]): string => items.map((item) => item.raw).join('\n\n');

type Ended = (outcome: InputOutcome) => void;

// @req FR-SBOARD-024 AC-6
/** What the gateway types in place of the lines it still kept back when the board was turned off. It outlives the desk. */
export class GatewayLines implements HeldLines {
  private readonly kept = new Map<string, Array<{ line: string; whole: string | null; ended: Ended }>>();
  private readonly left: ReportInput[] = [];

  /** whole: null when nobody needs the line any more. ended: told once what became of it. */
  keep(sessionKey: string, line: string, whole: string | null, ended: Ended): void {
    this.kept.set(sessionKey, [...(this.kept.get(sessionKey) ?? []), { line, whole, ended }]);
  }

  textNow(sessionKey: string, line: string): string | null {
    const found = this.kept.get(sessionKey)?.find((one) => one.line === line);
    if (!found) return line;
    if (found.whole === null) this.take(sessionKey, line);
    return found.whole;
  }

  done(sessionKey: string, line: string, outcome: InputOutcome): void {
    this.take(sessionKey, line)?.ended(outcome);
  }

  // @req FR-SBOARD-024 AC-8
  /** A report that could not be typed when the board was turned off. */
  leave(item: ReportInput): void {
    this.left.push(item);
  }

  /** What was left, for the board that is on now. */
  takeLeft(): ReportInput[] {
    return this.left.splice(0);
  }

  drop(sessionKey: string): void {
    const lines = this.kept.get(sessionKey) ?? [];
    this.kept.delete(sessionKey);
    for (const { ended } of lines) ended('unentered');
  }

  private take(sessionKey: string, line: string) {
    const lines = this.kept.get(sessionKey) ?? [];
    const at = lines.findIndex((one) => one.line === line);
    return at < 0 ? undefined : lines.splice(at, 1)[0];
  }
}

interface GatewayLine {
  line: string;
  items: readonly ReportInput[];
  /** There while the gateway types the line. */
  end?: () => void;
}

/** The inputs that wait for their recipient, in memory: after a restart the reports are still unread in the inbox. */
export class ReportQueue {
  private readonly waiting = new Map<string, readonly ReportInput[]>();
  /** Typed by the gateway later; `line` is what it was given. */
  private readonly atGateway = new Map<string, readonly GatewayLine[]>();
  private readonly flushing = new Set<string>();
  /** The inputs that have begun and not ended. */
  private readonly typings = new Set<{ recipient: string; items: readonly ReportInput[]; ended: Promise<void> }>();
  private off = false;
  /** Whether the reports may still be asked and marked. */
  private fileOpen = true;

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
      void this.typeWhole([item]);
      return;
    }
    this.waiting.set(item.recipient, [...(this.waiting.get(item.recipient) ?? []), item]);
  }

  // @req FR-SBOARD-024 AC-8
  private holdLeft(): void {
    // They are for the next board, not for the one that left them.
    if (this.off) return;
    for (const item of this.deps.gatewayLines.takeLeft()) this.hold(item);
  }

  // @req FR-SBOARD-008 AC-5
  drop(sessionKey: string): void {
    this.waiting.delete(sessionKey);
    const lines = this.atGateway.get(sessionKey) ?? [];
    this.atGateway.delete(sessionKey);
    for (const { end } of lines) end?.();
  }

  // @req FR-SBOARD-024 AC-6
  /** The board is turned off: what waits is typed whole and once, the way a message goes without the board. */
  async handOut(): Promise<void> {
    this.holdLeft();
    this.off = true;
    for (const [sessionKey, lines] of this.atGateway) for (const line of lines) this.leaveAtGateway(sessionKey, line);
    this.atGateway.clear();
    for (const [sessionKey, items] of this.waiting) this.keepWaiting(sessionKey, this.unread(items));
    const recipients = new Set([...this.waiting.keys(), ...[...this.typings].map(({ recipient }) => recipient)]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, HAND_OUT_LIMIT_MS); });
    await Promise.race([Promise.all([...recipients].map((sessionKey) => this.handOutTo(sessionKey))), limit]);
    clearTimeout(timer);
    // What is still on its way is typed all the same, but nothing can mark it as read any more.
    this.fileOpen = false;
    const left = [...[...this.typings].flatMap(({ items }) => items), ...[...this.waiting.values()].flat()];
    if (left.length > 0) console.warn(`[SessionBoard] not typed after ${HAND_OUT_LIMIT_MS / 1_000} s, so still unread: ${left.map(({ id }) => reportName(id)).join(', ')}`);
  }

  private leaveAtGateway(sessionKey: string, { line, items, end }: GatewayLine): void {
    if (end) {
      // Its text is in the terminal already: what follows depends on how that ends.
      this.deps.gatewayLines.keep(sessionKey, line, line, (outcome) => {
        this.settleAll(items, outcome);
        end();
      });
      return;
    }
    const unread = this.unread(items);
    this.deps.gatewayLines.keep(sessionKey, line, unread.length > 0 ? wholeText(unread) : null, (outcome) => {
      if (outcome === 'typed') this.recordWhole(unread);
    });
  }

  /** What came earlier is typed first, with what follows it. */
  private async handOutTo(sessionKey: string): Promise<void> {
    for (let begun = this.typingsOf(sessionKey); begun.length > 0; begun = this.typingsOf(sessionKey)) await Promise.all(begun);
    const items = this.waiting.get(sessionKey) ?? [];
    this.waiting.delete(sessionKey);
    await this.typeWhole(items);
  }

  private typingsOf(sessionKey: string): Array<Promise<void>> {
    return [...this.typings].filter(({ recipient }) => recipient === sessionKey).map(({ ended }) => ended);
  }

  private begin(recipient: string, items: readonly ReportInput[]): () => void {
    let resolve = () => {};
    const typing = { recipient, items, ended: new Promise<void>((done) => { resolve = done; }) };
    this.typings.add(typing);
    return () => {
      this.typings.delete(typing);
      resolve();
    };
  }

  // @req FR-SBOARD-024 AC-6
  /** A busy agent takes the text too, but a shell would run it: without an agent the report stays unread in the inbox. */
  private async typeWhole(items: readonly ReportInput[]): Promise<void> {
    const begun = items.map((item) => ({ item, end: this.begin(item.recipient, [item]) }));
    const until = Date.now() + HAND_OUT_LIMIT_MS;
    for (const { item, end } of begun) {
      const outcome = await this.agentIsThere(item.recipient, until) ? await this.deps.deliver(item.recipient, item.raw, item.submit) : 'away';
      if (outcome === 'away') console.warn(`[SessionBoard] no agent to type to, so still unread: ${reportName(item.id)}`);
      if (outcome === 'typed') this.recordWhole([item]);
      if (outcome === 'away' || outcome === 'refused') this.deps.gatewayLines.leave(item);
      end();
    }
  }

  private async agentIsThere(sessionKey: string, until: number): Promise<boolean> {
    let presence = this.deps.agentForTyping(sessionKey);
    while ((presence === 'awaited' || presence === 'looking') && Date.now() < until) {
      await new Promise((resolve) => { setTimeout(resolve, AGENT_LOOK_MS); });
      presence = this.deps.agentForTyping(sessionKey);
    }
    return presence === 'here';
  }

  private recordWhole(items: readonly ReportInput[]): void {
    for (const item of items) this.record([{ ...item, form: 'raw', text: item.raw }]);
  }

  private typed(items: readonly ReportInput[]): void {
    const unread = this.off ? this.unread(items) : [];
    this.record(items);
    // The line named the inbox, which is gone: the whole texts follow it.
    if (unread.length > 0 && lineOf(items) !== wholeText(items)) void this.typeWhole(unread);
  }

  private settleAll(items: readonly ReportInput[], outcome: InputOutcome): void {
    if (outcome === 'typed') this.typed(items);
    else if (outcome === 'refused') items.forEach((item) => this.hold(item));
  }

  /** For an input that is typed now: turning the board off waits until the returned function is told how it ended. */
  start(item: ReportInput): (outcome: InputOutcome) => 'raw' | 'notice' | 'held' {
    const end = this.begin(item.recipient, [item]);
    return (outcome) => {
      const delivery = this.settle(item, outcome);
      end();
      return delivery;
    };
  }

  // @req FR-SBOARD-008 AC-8
  /** Records what became of an input typed for one report. One without its Enter stays unread in the inbox and is not typed again. */
  private settle(item: ReportInput, outcome: InputOutcome): 'raw' | 'notice' | 'held' {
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
    const kept = this.atGateway.get(sessionKey)?.find((one) => one.line === line);
    if (!kept) return this.deps.gatewayLines.textNow(sessionKey, line);
    kept.items = this.unread(kept.items);
    if (kept.items.length > 0) {
      kept.end ??= this.begin(sessionKey, kept.items);
      return lineOf(kept.items);
    }
    this.takeFromGateway(sessionKey, line);
    return null;
  }

  // @req FR-SBOARD-006 AC-8
  /** What became of a line the gateway had kept back. */
  gatewayDone(sessionKey: string, line: string, outcome: InputOutcome): void {
    const kept = this.takeFromGateway(sessionKey, line);
    if (!kept) {
      this.deps.gatewayLines.done(sessionKey, line, outcome);
      return;
    }
    this.settleAll(kept.items, outcome);
    kept.end?.();
  }

  private keepAtGateway(sessionKey: string, items: readonly ReportInput[]): void {
    const kept = { line: lineOf(items), items };
    if (this.off) this.leaveAtGateway(sessionKey, kept);
    else this.atGateway.set(sessionKey, [...(this.atGateway.get(sessionKey) ?? []), kept]);
  }

  private takeFromGateway(sessionKey: string, line: string): GatewayLine | undefined {
    const lines = this.atGateway.get(sessionKey) ?? [];
    const kept = lines.find((one) => one.line === line);
    const left = lines.filter((one) => one !== kept);
    if (left.length > 0) this.atGateway.set(sessionKey, left);
    else this.atGateway.delete(sessionKey);
    return kept;
  }

  private unread(items: readonly ReportInput[]): readonly ReportInput[] {
    return this.fileOpen ? items.filter((item) => this.deps.reports.isUnread(item.id)) : items;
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
    this.holdLeft();
    for (const sessionKey of [...this.waiting.keys()]) {
      if (!this.deps.isOpen(sessionKey)) this.drop(sessionKey);
      else if (!this.flushing.has(sessionKey) && this.deps.holdReasons(sessionKey).length === 0) {
        this.flushing.add(sessionKey);
        void this.flushOne(sessionKey)
          .catch((error) => console.warn('[SessionBoard] could not type the waiting reports:', error))
          .finally(() => this.flushing.delete(sessionKey));
      }
    }
  }

  private async flushOne(sessionKey: string): Promise<void> {
    const items = this.unread(this.waiting.get(sessionKey)!);
    this.keepWaiting(sessionKey, items);
    if (items.length === 0) return;
    const end = this.begin(sessionKey, items);
    const outcome = await this.deps.deliver(sessionKey, lineOf(items), items.some((item) => item.submit));
    if (outcome !== 'refused') this.keepWaiting(sessionKey, (this.waiting.get(sessionKey) ?? []).filter((item) => !items.includes(item)));
    if (outcome === 'typed') this.typed(items);
    if (outcome === 'held') this.keepAtGateway(sessionKey, items);
    end();
  }

  private keepWaiting(sessionKey: string, items: readonly ReportInput[]): void {
    if (items.length > 0) this.waiting.set(sessionKey, items);
    else this.waiting.delete(sessionKey);
  }
}
