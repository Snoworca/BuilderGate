// FR-SBOARD-006, FR-SBOARD-008: types a report into its recipient whole, as a notice, or later and together with others.
import type { LeadInputMetrics } from './leadInputMetrics.js';
import { SEVERAL_SENDERS } from './leadInputMetrics.js';
import type { ProgressState } from './sessionMetaStore.js';
import { codePoints, oneLine, reportName, type SessionReportsStore } from './sessionReportsStore.js';

/** typed; held: the server types it itself once the main conversation is shown again; refused: nothing will be typed. */
export type InputOutcome = 'typed' | 'held' | 'refused';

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
  submit: boolean;
}

export interface ReportQueueDeps {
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
/** What is typed for a report; `raw` is the text of a short one. */
export function reportForm(id: number, state: ProgressState | null, tag: string | undefined, prompt: string, raw: string): Pick<ReportInput, 'form' | 'text'> {
  if (isShort(prompt)) return { form: 'raw', text: raw };
  const name = reportName(id);
  const notice = `report ${name} · ${state ?? 'message'} · "${oneLine(prompt, NOTICE_EXCERPT)}…" — read it with buildergate.session.inbox {"action":"read","id":"${name}"}`;
  return { form: 'notice', text: tag ? `${tag} ${notice}` : notice };
}

// @req FR-SBOARD-008 AC-4
function batchLine(items: readonly ReportInput[]): string {
  const counts = [...BATCH_STATES, null].map((state) => [items.filter((item) => item.state === state).length, state ?? 'messages'] as const);
  const shown = items.slice(0, BATCH_IDS).map((item) => reportName(item.id));
  if (items.length > BATCH_IDS) shown.push(`+${items.length - BATCH_IDS} more`);
  return `[BuilderGate inbox] reports ${items.length}: ${counts.filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`).join(', ')}`
    + ` — ${shown.join(', ')} — read with buildergate.session.inbox {"action":"list","status":"unread"}`;
}

/** The inputs that wait for their recipient, in memory: after a restart the reports are still unread in the inbox. */
export class ReportQueue {
  private readonly waiting = new Map<string, ReportInput[]>();
  private readonly flushing = new Set<string>();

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
    this.waiting.set(item.recipient, [...(this.waiting.get(item.recipient) ?? []), item]);
  }

  // @req FR-SBOARD-008 AC-5
  drop(sessionKey: string): void {
    this.waiting.delete(sessionKey);
  }

  /** Records what became of an input typed for one report. */
  settle(item: ReportInput, outcome: InputOutcome): 'raw' | 'notice' | 'held' {
    if (outcome === 'typed') {
      try {
        this.deps.reports.delivered(item.id, item.form);
        this.deps.metrics.typed(item.recipient, item.sender, item.form, item.text, [item.prompt]);
      } catch (error) {
        // It is typed already: an error to the sender would make it send the same again.
        console.warn('[SessionBoard] could not record a typed report:', error);
      }
      return item.form;
    }
    if (outcome === 'refused') this.hold(item);
    return 'held';
  }

  // @req FR-SBOARD-008 AC-3 AC-4 AC-5
  flush(): void {
    for (const sessionKey of [...this.waiting.keys()]) {
      if (!this.deps.isOpen(sessionKey)) this.drop(sessionKey);
      else if (!this.flushing.has(sessionKey) && this.deps.holdReasons(sessionKey).length === 0) {
        this.flushing.add(sessionKey);
        this.flushOne(sessionKey)
          .catch((error) => console.warn('[SessionBoard] could not type the waiting reports:', error))
          .finally(() => this.flushing.delete(sessionKey));
      }
    }
  }

  private async flushOne(sessionKey: string): Promise<void> {
    const items = this.waiting.get(sessionKey)!;
    const batch = items.length > 1;
    const text = batch ? batchLine(items) : items[0].text;
    const outcome = await this.deps.deliver(sessionKey, text, items.some((item) => item.submit));
    if (outcome === 'refused') return;
    const later = (this.waiting.get(sessionKey) ?? []).slice(items.length);
    if (later.length > 0) this.waiting.set(sessionKey, later);
    else this.waiting.delete(sessionKey);
    if (!batch) {
      this.settle(items[0], outcome);
      return;
    }
    if (outcome !== 'typed') return;
    for (const item of items) this.deps.reports.delivered(item.id, 'batched');
    this.deps.metrics.typed(sessionKey, SEVERAL_SENDERS, 'batched', text, items.map((item) => item.prompt));
  }
}
