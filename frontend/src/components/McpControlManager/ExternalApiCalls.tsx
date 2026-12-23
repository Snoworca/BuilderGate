// FR-MCP-036 AC-6: the call record, filtered by token and result.
import { useState } from 'react';
import { Chip, Field, Select } from '../ui';
import { t, tn, type MessageKey } from '../../i18n/i18n.ts';
import { filterCalls, formatExternalApiTime, type CallFilter, type ExternalApiCall, type ExternalApiToken } from './externalApiModel';

const KIND_LABELS = {
  input: 'externalApi.kind.input',
  list: 'externalApi.kind.list',
  status: 'externalApi.kind.status',
  output: 'externalApi.kind.output',
  control: 'externalApi.kind.control',
} as const satisfies Record<ExternalApiCall['kind'], MessageKey>;

export function ExternalApiCalls({ calls, tokens }: { calls: ExternalApiCall[]; tokens: ExternalApiToken[] }) {
  const [filter, setFilter] = useState<CallFilter>({ tokenId: '', result: 'all' });
  const shown = filterCalls(calls, filter);
  return (
    <>
      <div className="external-api-filters">
        <Field label={t('externalApi.calls.token')} htmlFor="external-api-call-token">
          <Select id="external-api-call-token" value={filter.tokenId} onChange={(event) => setFilter({ ...filter, tokenId: event.target.value })}>
            <option value="">{t('externalApi.calls.allTokens')}</option>
            {tokens.map((token) => <option key={token.id} value={token.id}>{`${token.name} (${token.last4})`}</option>)}
          </Select>
        </Field>
        <Field label={t('externalApi.calls.result')} htmlFor="external-api-call-result">
          <Select id="external-api-call-result" value={filter.result} onChange={(event) => setFilter({ ...filter, result: event.target.value as CallFilter['result'] })}>
            <option value="all">{t('externalApi.calls.all')}</option>
            <option value="ok">{t('externalApi.calls.ok')}</option>
            <option value="failed">{t('externalApi.calls.failed')}</option>
          </Select>
        </Field>
      </div>
      {shown.length === 0 && <div className="mcp-control-empty">{t('externalApi.calls.empty')}</div>}
      <div className="external-api-list">
        {/* The record is replaced as a whole, so the position is a stable key within one reading. */}
        {shown.map((call, index) => <CallRow key={index} call={call} />)}
      </div>
      <p className="external-api-note">{t('externalApi.calls.keeps')}</p>
    </>
  );
}

function CallRow({ call }: { call: ExternalApiCall }) {
  const ok = call.code === 'OK';
  return (
    <div className="external-api-call" data-external-call={call.kind}>
      <div className="mcp-control-item-title">
        <Chip tone={ok ? 'ok' : 'danger'}>{ok ? call.status : `${call.status} ${call.code}`}</Chip>
        {/* @req OBS-MCP-002 AC-4 */}
        {call.count !== undefined && <span>{tn('externalApi.calls.times', call.count)}</span>}
        <strong>{t(KIND_LABELS[call.kind])}</strong>
        {call.session && <span>{call.session.name}</span>}
        {call.byLead && <Chip>{t('externalApi.calls.byLead')}</Chip>}
        {call.action && <code>{call.action}</code>}
        {call.lineCount !== undefined && <span>{tn('externalApi.calls.lines', call.lineCount)}</span>}
      </div>
      {call.promptPreview && <p className="external-api-preview">{call.promptPreview}</p>}
      <div className="mcp-control-item-meta">
        <span>{formatExternalApiTime(call.at)}</span>
        <span>{call.tokenName}</span>
        <span>{call.sourceIp}</span>
        {call.assignmentId && <code>{call.assignmentId}</code>}
      </div>
    </div>
  );
}
