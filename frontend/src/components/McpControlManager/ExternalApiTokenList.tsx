// FR-MCP-036 AC-3: the tokens, with the finished ones folded away.
import { Button, Chip } from '../ui';
import { t, tn } from '../../i18n/i18n.ts';
import { formatExternalApiTime, tokenStateOf, type ExternalApiToken, type ExternalApiTokenList as TokenList } from './externalApiModel';

interface RowActions {
  busy: boolean;
  onRotate: (token: ExternalApiToken) => void;
  onRevoke: (token: ExternalApiToken) => void;
}

interface Props extends RowActions {
  tokens: ExternalApiToken[];
  workspaces: TokenList['workspaces'];
  now: number;
  onNew: () => void;
}

export function ExternalApiTokenList({ tokens, workspaces, now, onNew, ...actions }: Props) {
  const isRetired = (token: ExternalApiToken) => ['expired', 'revoked'].includes(tokenStateOf(token, now).state);
  const retired = tokens.filter(isRetired);
  const row = (token: ExternalApiToken) => <TokenRow key={token.id} token={token} workspaces={workspaces} now={now} {...actions} />;
  return (
    <>
      <div className="external-api-head">
        <p className="external-api-note">{t('externalApi.tokens.intro')}</p>
        <Button variant="primary" size="md" icon="plus" onClick={onNew}>{t('externalApi.tokens.new')}</Button>
      </div>
      {tokens.length === 0 && <div className="mcp-control-empty">{t('externalApi.tokens.empty')}</div>}
      <div className="external-api-list">{tokens.filter((token) => !isRetired(token)).map(row)}</div>
      {retired.length > 0 && (
        <details className="external-api-fold">
          <summary>{tn('externalApi.tokens.retired', retired.length)}</summary>
          <div className="external-api-list">{retired.map(row)}</div>
        </details>
      )}
      <p className="external-api-note">{t('externalApi.tokens.hashOnly')}</p>
    </>
  );
}

function TokenRow({ token, workspaces, now, busy, onRotate, onRevoke }: RowActions & Pick<Props, 'workspaces' | 'now'> & { token: ExternalApiToken }) {
  const state = tokenStateOf(token, now);
  const nameOf = (id: string) => workspaces.find((workspace) => workspace.id === id)?.name ?? t('externalApi.range.deleted');
  return (
    <div className="mcp-control-item" data-token-id={token.id}>
      <div className="mcp-control-item-main">
        <div className="mcp-control-item-title">
          <h3>{token.name}</h3>
          <code className="external-api-mask">{`bgx_••••${token.last4}`}</code>
          {state.state === 'expiring' && <Chip tone="warn" icon="alert">{tn('externalApi.tokens.expiresIn', state.daysLeft)}</Chip>}
          {state.state === 'expired' && <Chip tone="warn">{t('externalApi.tokens.expired')}</Chip>}
          {state.state === 'revoked' && <Chip tone="danger">{t('externalApi.tokens.revoked')}</Chip>}
        </div>
        <div className="mcp-control-item-meta">
          {token.scopes.map((scope) => <Chip key={scope}>{scope}</Chip>)}
          <span>{token.workspaceIds === null ? t('externalApi.range.all') : t('externalApi.range.chosen', { names: token.workspaceIds.map(nameOf).join(', ') })}</span>
          <span>{token.lastUsedAt ? t('externalApi.tokens.lastUsed', { time: formatExternalApiTime(token.lastUsedAt) }) : t('externalApi.tokens.neverUsed')}</span>
          <span>{token.expiresAt ? t('externalApi.tokens.expiry', { time: formatExternalApiTime(token.expiresAt) }) : t('externalApi.tokens.noExpiry')}</span>
        </div>
      </div>
      {state.state !== 'revoked' && (
        <div className="mcp-control-item-actions">
          <Button size="sm" icon="refresh" disabled={busy} onClick={() => onRotate(token)}>{t(state.state === 'expired' ? 'externalApi.tokens.reissue' : 'externalApi.tokens.rotate')}</Button>
          <Button size="sm" variant="danger-text" disabled={busy} onClick={() => onRevoke(token)}>{t('externalApi.tokens.revoke')}</Button>
        </div>
      )}
    </div>
  );
}
