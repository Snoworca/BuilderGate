// FR-DEC-016: the export button of the decision window, its menu, the one export it runs at a time and the line that
// tells how the export went. The rules are in decisionExportModel.ts; this file is the browser around them.
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import { apiErrorLine } from '../../services/apiErrorMessages.ts';
import { ContextMenu, type ContextMenuItem } from '../ContextMenu/ContextMenu';
import { Icon } from '../common/Icon.tsx';
import { IconButton } from '../common/IconButton';
import { Button } from '../ui';
import {
  exportPhase,
  IDLE_EXPORT,
  prepareDecisionExport,
  runDecisionExport,
  saveExportFile,
  type ExportFile,
  type ExportSaveDevice,
  type ExportState,
} from './decisionExportModel.ts';
import { renderDecisionMermaid } from './decisionMermaid.ts';
import type { DecisionClient } from './decisionModel.ts';
import type { DecisionTheme } from './decisionTheme.ts';

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

// @req FR-DEC-016 AC-10
/** Saves the file through a Blob link named as the server named it; the object URL is revoked afterwards. */
function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

type ShareData = { files: File[] };

function saveDevice(isTouchInput: boolean): ExportSaveDevice {
  const browser = navigator as Navigator & { canShare?: (data: ShareData) => boolean; share?: (data: ShareData) => Promise<void> };
  return {
    isTouchInput,
    ...(typeof browser.canShare === 'function' ? { canShare: (data: ShareData) => browser.canShare!(data) } : {}),
    ...(typeof browser.share === 'function' ? { share: (data: ShareData) => browser.share!(data) } : {}),
    download: downloadBlob,
  };
}

export interface DecisionExportSource {
  id: string;
  /** The client and the mermaid sources as they are when the export starts. */
  client: () => DecisionClient;
  sources: () => string[];
  isTouchInput: boolean;
}

export interface DecisionExporter {
  state: ExportState;
  /** Starts an export in the theme; nothing while one runs. */
  start(theme: DecisionTheme): void;
  retry(): void;
  /** Offers the saved file to the share sheet again. */
  share(): void;
  dismiss(): void;
}

// @req FR-DEC-016 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8 AC-9
// @req FR-DEC-011 AC-13
/** The one export of a decision window: draws the diagrams, asks the server for the file and saves or shares it. */
export function useDecisionExport({ id, client, sources, isTouchInput }: DecisionExportSource): DecisionExporter {
  const [state, dispatch] = useReducer(exportPhase, IDLE_EXPORT);
  const runningRef = useRef(false);
  const themeRef = useRef<DecisionTheme>('dark');
  const fileRef = useRef<ExportFile | null>(null);
  const timersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  const latestRef = useRef({ client, sources, isTouchInput });
  useEffect(() => { latestRef.current = { client, sources, isTouchInput }; });
  useEffect(() => {
    const timers = timersRef.current;
    return () => { for (const timer of timers) clearTimeout(timer); };
  }, []);

  const start = useCallback((theme: DecisionTheme) => {
    if (runningRef.current) return;
    runningRef.current = true;
    themeRef.current = theme;
    const latest = latestRef.current;
    void runDecisionExport({
      schedule: (run, ms) => {
        const timer = setTimeout(() => { timersRef.current.delete(timer); run(); }, ms);
        timersRef.current.add(timer);
        return () => { timersRef.current.delete(timer); clearTimeout(timer); };
      },
      dispatch,
      prepare: () => prepareDecisionExport({
        sources: latest.sources(),
        theme,
        uiLang: activeLanguage(),
        render: renderDecisionMermaid,
        sha256: sha256Hex,
        send: (body) => latest.client().exportHtml(id, body),
      }),
      save: (file) => {
        fileRef.current = file;
        return saveExportFile(file, saveDevice(latest.isTouchInput));
      },
    }).finally(() => { runningRef.current = false; });
  }, [id]);

  const retry = useCallback(() => start(themeRef.current), [start]);
  const dismiss = useCallback(() => dispatch({ type: 'dismiss' }), []);
  const share = useCallback(() => {
    const file = fileRef.current;
    const device = saveDevice(true);
    if (file === null || device.share === undefined) return;
    device.share({ files: [new File([file.blob], file.fileName, { type: 'text/html' })] }).then(dismiss, () => undefined);
  }, [dismiss]);

  return { state, start, retry, share, dismiss };
}

export interface DecisionExportButtonProps {
  state: ExportState;
  /** Only a pending request takes an imported result. */
  pending: boolean;
  onDownload: () => void;
  onImport: () => void;
}

// @req FR-DEC-016 AC-1 AC-2 AC-5 AC-6 AC-14
/** The header button left of the theme toggle: opens the file menu, and shows the export under way or just done. */
export function DecisionExportButton({ state, pending, onDownload, onImport }: DecisionExportButtonProps) {
  const [menu, setMenu] = useState<{ x: number; y: number; anchor: HTMLButtonElement } | null>(null);
  /** The desktop menu does not give the focus back by itself, so closing it does. */
  const closeMenu = () => {
    menu?.anchor.focus();
    setMenu(null);
  };
  const preparing = state.phase === 'preparing';
  const items: ContextMenuItem[] = [
    { label: t('decision.export.menuTitle'), description: t('decision.export.wholeRequest'), disabled: true },
    { label: t('decision.export.download'), onClick: onDownload },
    ...(pending ? [{ label: t('decision.export.importResult'), onClick: onImport }] : []),
  ];
  return (
    <>
      {menu !== null && (
        <ContextMenu position={menu} onClose={closeMenu} items={items} restoreFocusElement={menu.anchor} title={t('decision.export.menuTitle')} />
      )}
      <IconButton
        icon={state.phase === 'done' ? 'check' : 'download'}
        label={t('decision.export.label')}
        className="decision-export-button"
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        aria-busy={preparing ? true : undefined}
        data-export-phase={state.phase}
        onClick={(event) => {
          if (preparing) return;
          const rect = event.currentTarget.getBoundingClientRect();
          setMenu({ x: rect.left, y: rect.bottom, anchor: event.currentTarget });
        }}
      />
    </>
  );
}

export interface DecisionExportLineProps {
  exporter: DecisionExporter;
}

// @req FR-DEC-016 AC-5 AC-6 AC-7 AC-9
/** How the export went, announced as a status: preparing (after 300 ms), the saved file, or the reason it failed with a retry. */
export function DecisionExportLine({ exporter }: DecisionExportLineProps) {
  const { state } = exporter;
  if (state.phase === 'preparing') {
    return state.drawn ? <p className="decision-export-line decision-export-preparing" role="status">{t('decision.export.preparing')}</p> : null;
  }
  if (state.failure !== null) {
    return (
      <p className="decision-export-line decision-export-failure" role="status">
        <Icon name="alert" />
        <span className="decision-export-text">{apiErrorLine(state.failure.code, state.failure.message) || t('decision.export.failed')}</span>
        <Button size="md" className="decision-export-retry" onClick={exporter.retry}>{t('decision.export.retry')}</Button>
        <IconButton icon="close" label={t('common.close')} className="decision-export-dismiss" onClick={exporter.dismiss} />
      </p>
    );
  }
  if (state.fileName === null) return null;
  return (
    <p className="decision-export-line decision-export-status" role="status">
      <Icon name="check" />
      <span className="decision-export-text">{t('decision.export.saved', { fileName: state.fileName })}</span>
      {state.shareOffered && <Button size="md" className="decision-export-share" onClick={exporter.share}>{t('decision.export.share')}</Button>}
      <IconButton icon="close" label={t('common.close')} className="decision-export-dismiss" onClick={exporter.dismiss} />
    </p>
  );
}
