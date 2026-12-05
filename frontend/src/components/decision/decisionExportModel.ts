// FR-DEC-016, FR-DEC-018: the rules of the export button and the import panel, with no DOM and no network: which
// mermaid fences are drawn for the file, the export sequence, the phase of the button, share or download, and the
// checks an imported result gets before it is uploaded.
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  choicesFromAnswers,
  EMPTY_CHOICE,
  type DecisionChoice,
  type DecisionDocument,
  type DecisionExplanationView,
  type DecisionExportBody,
  type DecisionExportResult,
  type DecisionStagedAnswer,
} from './decisionModel.ts';
import type { DecisionTheme } from './decisionTheme.ts';

/** FR-DEC-016 AC-5: the preparing state is drawn only when the file takes longer than this. */
export const EXPORT_DRAW_DELAY_MS = 300;
/** FR-DEC-016 AC-6: how long the check mark shows. */
export const EXPORT_DONE_MS = 2000;
/** FR-DEC-018 AC-2: the largest result text the server takes, in UTF-8 bytes. */
export const DECISION_RESULT_MAX_BYTES = 64 * 1024;
/** The code of a result text or file above DECISION_RESULT_MAX_BYTES. */
export const DECISION_RESULT_TOO_LARGE = 'DECISION_RESULT_TOO_LARGE';
/** The code of an export that failed in the browser or on its way, not refused by the server. */
export const DECISION_EXPORT_FAILED = 'DECISION_EXPORT_FAILED';

interface MarkdownNode {
  type: string;
  lang?: string | null;
  value?: string;
  children?: MarkdownNode[];
}

// @req FR-DEC-016 AC-3
/**
 * The mermaid fences of one markdown text, in order, as the server finds them (mermaidFencesOf): the code nodes of the
 * markdown tree whose language is mermaid, read by the parser the decision window draws with. A fence inside a list
 * item or a block quote so comes without the indentation and the quote marks of its container. No DOM is used:
 * the tree is taken from a plugin and the element the call returns is dropped.
 */
function mermaidFences(markdown: string | null | undefined): string[] {
  if (!markdown) return [];
  const found: string[] = [];
  const walk = (node: MarkdownNode): void => {
    if (node.type === 'code' && node.lang === 'mermaid') found.push(node.value ?? '');
    for (const child of node.children ?? []) walk(child);
  };
  Markdown({ children: markdown, remarkPlugins: [remarkGfm, () => (tree: unknown) => { walk(tree as MarkdownNode); }] });
  return found;
}

// @req FR-DEC-016 AC-3
/** Every mermaid source of the request and its explanation answers, each once, drawn in the window or not. */
export function collectMermaidSources(doc: DecisionDocument, explanations: readonly DecisionExplanationView[]): string[] {
  const texts: Array<string | null | undefined> = [doc.background];
  for (const item of doc.items) {
    texts.push(item.detail);
    for (const option of item.options) texts.push(option.description);
  }
  for (const reference of doc.references) texts.push(reference.body);
  for (const explanation of explanations) for (const answer of explanation.answers) texts.push(answer.body);
  return [...new Set(texts.flatMap(mermaidFences))];
}

export interface DecisionExportPreparation {
  sources: readonly string[];
  theme: DecisionTheme;
  uiLang: string;
  render(code: string, theme: DecisionTheme): Promise<{ svg: string } | { source: string }>;
  sha256(text: string): Promise<string>;
  send(body: DecisionExportBody): Promise<DecisionExportResult>;
}

// @req FR-DEC-016 AC-3 AC-4
// @req SEC-DEC-002 AC-11
// @req FR-DEC-011 AC-13
/** Draws the sources one after another in the theme and asks for the file; a diagram that does not draw stays source text. */
export async function prepareDecisionExport({ sources, theme, uiLang, render, sha256, send }: DecisionExportPreparation): Promise<DecisionExportResult> {
  const diagrams: DecisionExportBody['diagrams'] = [];
  for (const source of sources) {
    const drawn = await render(source, theme).catch(() => null);
    if (drawn !== null && 'svg' in drawn) diagrams.push({ sourceHash: await sha256(source), svg: drawn.svg });
  }
  return send({ theme, uiLang, diagrams });
}

export interface ExportFailure {
  code: string;
  message: string;
}

export interface ExportState {
  phase: 'idle' | 'preparing' | 'done';
  /** The preparing state is on screen: 300 ms passed. */
  drawn: boolean;
  /** The file last saved, which the status line names. */
  fileName: string | null;
  failure: ExportFailure | null;
  /** A share was refused and the file was downloaded: the status line offers the share again. */
  shareOffered: boolean;
}

export type ExportEvent =
  | { type: 'start' }
  | { type: 'draw' }
  | { type: 'saved'; fileName: string; shareOffered: boolean }
  | { type: 'settled' }
  | { type: 'failed'; code: string; message: string }
  | { type: 'cancelled' }
  | { type: 'dismiss' };

export const IDLE_EXPORT: ExportState = Object.freeze({ phase: 'idle', drawn: false, fileName: null, failure: null, shareOffered: false });

// @req FR-DEC-016 AC-5 AC-6 AC-7
/** The phase of the export button; a failure is the idle phase with its reason. */
export function exportPhase(state: ExportState, event: ExportEvent): ExportState {
  switch (event.type) {
    case 'start': return state.phase === 'preparing' ? state : { ...IDLE_EXPORT, phase: 'preparing' };
    case 'draw': return state.phase === 'preparing' ? { ...state, drawn: true } : state;
    case 'saved': return { phase: 'done', drawn: false, fileName: event.fileName, failure: null, shareOffered: event.shareOffered };
    case 'settled': return state.phase === 'done' ? { ...state, phase: 'idle' } : state;
    case 'failed': return { ...IDLE_EXPORT, failure: { code: event.code, message: event.message } };
    case 'cancelled':
    case 'dismiss': return IDLE_EXPORT;
  }
}

export type ExportSaveOutcome = 'shared' | 'cancelled' | 'downloaded' | 'downloaded-share-offered';

export interface ExportFile {
  blob: Blob;
  fileName: string;
}

export interface DecisionExportRun {
  /** Runs `run` after `ms`; the returned function cancels it. */
  schedule(run: () => void, ms: number): () => void;
  dispatch(event: ExportEvent): void;
  prepare(): Promise<DecisionExportResult>;
  save(file: ExportFile): Promise<ExportSaveOutcome>;
}

// @req FR-DEC-016 AC-5 AC-6 AC-7
/** One export from the press to the saved file, told as events; no timer is left behind when it fails. */
export async function runDecisionExport({ schedule, dispatch, prepare, save }: DecisionExportRun): Promise<void> {
  dispatch({ type: 'start' });
  const cancelDraw = schedule(() => dispatch({ type: 'draw' }), EXPORT_DRAW_DELAY_MS);
  const failed = (message: string): DecisionExportResult => ({ ok: false, code: DECISION_EXPORT_FAILED, message });
  const result = await prepare().catch((error: unknown) => failed(error instanceof Error ? error.message : ''));
  cancelDraw();
  if (!result.ok) {
    dispatch({ type: 'failed', code: result.code, message: result.message });
    return;
  }
  const outcome = await save({ blob: result.blob, fileName: result.fileName }).catch(() => null);
  if (outcome === null) {
    dispatch({ type: 'failed', code: DECISION_EXPORT_FAILED, message: '' });
    return;
  }
  if (outcome === 'cancelled') {
    dispatch({ type: 'cancelled' });
    return;
  }
  dispatch({ type: 'saved', fileName: result.fileName, shareOffered: outcome === 'downloaded-share-offered' });
  schedule(() => dispatch({ type: 'settled' }), EXPORT_DONE_MS);
}

export interface ExportSaveDevice {
  isTouchInput: boolean;
  canShare?: (data: { files: File[] }) => boolean;
  share?: (data: { files: File[] }) => Promise<void>;
  download(blob: Blob, fileName: string): void;
}

// @req FR-DEC-016 AC-8 AC-9 AC-10
/** Shares the file on a touch device that can share files, else downloads it; a cancelled share is no error. */
export async function saveExportFile({ blob, fileName }: ExportFile, device: ExportSaveDevice): Promise<ExportSaveOutcome> {
  if (device.isTouchInput && device.canShare && device.share) {
    const data = { files: [new File([blob], fileName, { type: 'text/html' })] };
    if (device.canShare(data)) {
      const refusal = await device.share(data).then(() => null, (error: unknown) => (error instanceof Error ? error.name : 'Error'));
      if (refusal === null) return 'shared';
      if (refusal === 'AbortError') return 'cancelled';
      device.download(blob, fileName);
      return 'downloaded-share-offered';
    }
  }
  device.download(blob, fileName);
  return 'downloaded';
}

// @req FR-DEC-018 AC-2
export function isResultTooLarge(text: string): boolean {
  return new TextEncoder().encode(text).length > DECISION_RESULT_MAX_BYTES;
}

// @req FR-DEC-018 AC-2
/** Whether a file is above the limit by its size alone; such a file is refused without being read. */
export function isResultFileTooLarge(file: Pick<File, 'size'>): boolean {
  return file.size > DECISION_RESULT_MAX_BYTES;
}

const comparable = (choice: DecisionChoice): string =>
  JSON.stringify([[...choice.selected].sort(), choice.other ? choice.otherText : null, choice.text, choice.note, choice.later]);

// @req FR-DEC-018 AC-6
/** The numbers of the items whose staged answer is not what the user has in the form. */
export function stagedDiffItemNos(doc: DecisionDocument, choices: readonly DecisionChoice[], stagedAnswers: readonly DecisionStagedAnswer[]): number[] {
  const staged = choicesFromAnswers(doc, stagedAnswers);
  return doc.items.filter((_item, index) => comparable(staged[index]) !== comparable(choices[index] ?? EMPTY_CHOICE)).map((item) => item.no);
}
