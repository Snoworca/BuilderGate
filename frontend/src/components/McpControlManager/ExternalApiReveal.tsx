// FR-MCP-036 AC-1: the one screen that shows a whole token.
import { useState } from 'react';
import { Banner, Button } from '../ui';
import { copyTextToClipboard } from '../../utils/clipboardCopy.ts';
import { t } from '../../i18n/i18n.ts';
import { connectionCheckBlock } from './externalApiModel';

export interface RevealedToken {
  token: string;
  name: string;
  /** The check command lists the sessions, so it needs the read scope. */
  canRead: boolean;
  rotated: boolean;
}

export function ExternalApiReveal({ revealed, onCopied, onGuide, onDone }: {
  revealed: RevealedToken;
  onCopied: () => void;
  onGuide: () => void;
  onDone: () => void;
}) {
  const [outcome, setOutcome] = useState<'token' | 'block' | 'failed' | null>(null);
  const block = connectionCheckBlock(window.location.origin, revealed.token);
  const copy = async (text: string, what: 'token' | 'block') => {
    try {
      await copyTextToClipboard(text);
      setOutcome(what);
      onCopied();
    } catch {
      setOutcome('failed');
    }
  };
  const copyIcon = (what: 'token' | 'block') => (outcome === what ? 'check' : 'copy');

  return (
    <div className="external-api-reveal">
      <h3>{revealed.name}</h3>
      <p className="external-api-note">{t(revealed.rotated ? 'externalApi.reveal.rotated' : 'externalApi.reveal.issued')}</p>
      <Banner tone="warn" icon="alert" title={t('externalApi.reveal.once')} description={t('externalApi.reveal.onceHelp')} />
      <div className="external-api-secret">
        <code data-testid="external-api-secret">{revealed.token}</code>
        <Button variant="primary" size="md" icon={copyIcon('token')} onClick={() => void copy(revealed.token, 'token')}>{t('externalApi.reveal.copy')}</Button>
      </div>
      {revealed.canRead ? (
        <>
          <p className="external-api-note">{t('externalApi.reveal.block')}</p>
          <div className="external-api-secret">
            <pre className="external-api-code">{block}</pre>
            <Button size="md" icon={copyIcon('block')} onClick={() => void copy(block, 'block')}>{t('externalApi.reveal.copyBlock')}</Button>
          </div>
          <p className="external-api-note">{t('externalApi.selfSigned')}</p>
        </>
      ) : <p className="external-api-note">{t('externalApi.reveal.noRead')}</p>}
      <p role="status" className="external-api-note">
        {outcome === 'failed' && t('mcp.common.copyFailed')}
        {(outcome === 'token' || outcome === 'block') && t('externalApi.reveal.copied')}
      </p>
      <div className="mcp-control-actions">
        <Button size="md" onClick={onGuide}>{t('externalApi.reveal.guide')}</Button>
        <Button size="md" onClick={onDone}>{t('externalApi.reveal.done')}</Button>
      </div>
    </div>
  );
}
