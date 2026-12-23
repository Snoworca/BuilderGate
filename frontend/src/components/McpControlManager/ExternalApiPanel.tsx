// FR-MCP-036: MCP settings > External API. Issues and keeps the tokens of the external session API, and
// shows how to use it and what was called. A whole token lives only in this component's state, from the
// answer that carried it until the user leaves it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { MessageBox } from '../dialog';
import { Icon } from '../common/Icon';
import { Button, Spinner } from '../ui';
import { externalApiClient } from '../../services/api';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { ExternalApiCalls } from './ExternalApiCalls';
import { ExternalApiGuide } from './ExternalApiGuide';
import { ExternalApiReveal, type RevealedToken } from './ExternalApiReveal';
import { ExternalApiTokenForm } from './ExternalApiTokenForm';
import { ExternalApiTokenList } from './ExternalApiTokenList';
import type { ExternalApiCall, ExternalApiIssued, ExternalApiIssueInput, ExternalApiToken, ExternalApiTokenList as TokenList } from './externalApiModel';
import './ExternalApiPanel.css';

/** Runs `leave` now, or after the user agreed to lose a token that was not copied. */
export type LeaveGuard = (leave: () => void) => void;

type View = 'tokens' | 'guide' | 'calls';
type Confirmation = { action: 'rotate' | 'revoke'; token: ExternalApiToken };

const VIEWS: ReadonlyArray<{ id: View; label: MessageKey }> = [
  { id: 'tokens', label: 'externalApi.view.tokens' },
  { id: 'guide', label: 'externalApi.view.guide' },
  { id: 'calls', label: 'externalApi.view.calls' },
];

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function ExternalApiPanel({ active, leaveGuard }: {
  active: boolean;
  /** The dialog asks this before it changes the tab or closes. */
  leaveGuard: { current: LeaveGuard | null };
}) {
  const [view, setView] = useState<View>('tokens');
  const [list, setList] = useState<TokenList & { readAt: number } | null>(null);
  const [calls, setCalls] = useState<ExternalApiCall[]>([]);
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<RevealedToken | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [pendingLeave, setPendingLeave] = useState<{ go: () => void } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Moves on when the user leaves the tab, so an answer that comes later is dropped. */
  const visit = useRef(0);

  const load = useCallback(async () => {
    const current = visit.current;
    try {
      const [tokens, record] = await Promise.all([externalApiClient.list(), externalApiClient.calls()]);
      if (current !== visit.current) return;
      setList({ ...tokens, readAt: Date.now() });
      setCalls(record);
    } catch (nextError) {
      if (current === visit.current) setError(messageOf(nextError));
    }
  }, []);

  const forgetToken = useCallback(() => {
    setRevealed(null);
    setCopied(false);
  }, []);

  // @req FR-MCP-036 AC-2
  useEffect(() => {
    if (!active) return undefined;
    void load();
    return () => {
      visit.current += 1;
      forgetToken();
      setCreating(false);
      setConfirmation(null);
      setBusy(false);
      setError(null);
    };
  }, [active, forgetToken, load]);

  // @req FR-MCP-036 AC-1
  const askBeforeLeaving = useCallback<LeaveGuard>((leave) => {
    const go = () => {
      setPendingLeave(null);
      forgetToken();
      leave();
    };
    if (revealed && !copied) setPendingLeave({ go });
    else go();
  }, [copied, forgetToken, revealed]);

  useEffect(() => {
    leaveGuard.current = active ? askBeforeLeaving : null;
    return () => { leaveGuard.current = null; };
  }, [active, askBeforeLeaving, leaveGuard]);

  /** One request that changes the tokens. Its answer is dropped when the user left meanwhile. */
  const change = async <T,>(request: () => Promise<T>, done: (answer: T) => void) => {
    const current = visit.current;
    setBusy(true);
    setError(null);
    try {
      const answer = await request();
      if (current !== visit.current) return;
      done(answer);
      await load();
    } catch (nextError) {
      if (current === visit.current) setError(messageOf(nextError));
    } finally {
      if (current === visit.current) setBusy(false);
    }
  };

  // @req FR-MCP-036 AC-7
  const reveal = (rotated: boolean) => ({ token, details }: ExternalApiIssued) => {
    setView('tokens');
    setCreating(false);
    setCopied(false);
    setRevealed({ token, name: details.name, canRead: details.scopes.includes('session:read'), rotated });
  };
  const issue = (input: ExternalApiIssueInput) => change(() => externalApiClient.issue(input), reveal(false));
  const confirm = ({ action, token }: Confirmation) => {
    setConfirmation(null);
    if (action === 'rotate') return change(() => externalApiClient.rotate(token.id), reveal(true));
    return change(() => externalApiClient.revoke(token.id), () => undefined);
  };
  const show = (next: View) => askBeforeLeaving(() => {
    setView(next);
    setCreating(false);
    setError(null);
    void load();
  });

  function renderTokens() {
    if (revealed) {
      return <ExternalApiReveal revealed={revealed} onCopied={() => setCopied(true)} onGuide={() => show('guide')} onDone={() => askBeforeLeaving(() => undefined)} />;
    }
    if (!list) return error ? null : <div className="mcp-control-loading" role="status"><Spinner />{t('externalApi.loading')}</div>;
    if (creating) {
      return <ExternalApiTokenForm workspaces={list.workspaces} now={list.readAt} busy={busy} onIssue={(input) => void issue(input)} onCancel={() => setCreating(false)} />;
    }
    return (
      <ExternalApiTokenList
        tokens={list.tokens}
        workspaces={list.workspaces}
        now={list.readAt}
        busy={busy}
        onNew={() => setCreating(true)}
        onRotate={(token) => setConfirmation({ action: 'rotate', token })}
        onRevoke={(token) => setConfirmation({ action: 'revoke', token })}
      />
    );
  }

  return (
    <div className="mcp-control-section external-api">
      <div className="external-api-views" role="group" aria-label={t('mcp.tab.external')}>
        {VIEWS.map(({ id, label }) => (
          <Button key={id} size="sm" variant={view === id ? 'primary' : 'secondary'} aria-pressed={view === id} onClick={() => show(id)}>{t(label)}</Button>
        ))}
      </div>
      {error && <div className="mcp-control-error" role="alert"><Icon name="alert" size={14} /><span>{error}</span></div>}
      {view === 'tokens' && renderTokens()}
      {view === 'guide' && <ExternalApiGuide origin={window.location.origin} />}
      {view === 'calls' && <ExternalApiCalls calls={calls} tokens={list?.tokens ?? []} />}
      {confirmation && (
        <MessageBox
          dialogId="external-api-confirm"
          title={confirmation.token.name}
          message={t(confirmation.action === 'rotate' ? 'externalApi.rotate.message' : 'externalApi.revoke.message')}
          okLabel={t(confirmation.action === 'rotate' ? 'externalApi.rotate.confirm' : 'externalApi.revoke.confirm')}
          okVariant={confirmation.action === 'rotate' ? 'primary' : 'danger'}
          onOk={() => void confirm(confirmation)}
          onCancel={() => setConfirmation(null)}
        />
      )}
      {pendingLeave && (
        <MessageBox
          dialogId="external-api-leave"
          title={t('externalApi.leave.title')}
          message={t('externalApi.leave.message')}
          okLabel={t('externalApi.leave.go')}
          cancelLabel={t('externalApi.leave.stay')}
          okVariant="danger"
          onOk={pendingLeave.go}
          onCancel={() => setPendingLeave(null)}
        />
      )}
    </div>
  );
}
