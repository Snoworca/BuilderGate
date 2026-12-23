// FR-MCP-036 AC-1 AC-4: a new token. Only the name is typed; everything else is picked.
import { useState, type ReactNode } from 'react';
import { Icon } from '../common/Icon';
import { Button, Checkbox, Field, Select, TextInput } from '../ui';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import {
  createTokenForm,
  EXPIRY_CHOICES,
  EXTERNAL_API_SCOPES,
  formBlocker,
  issueInputOf,
  RATE_CHOICES,
  type ExpiryChoice,
  type ExternalApiIssueInput,
  type ExternalApiScope,
  type ExternalApiTokenList,
} from './externalApiModel';

const SCOPE_HELP = {
  'session:input': 'externalApi.scope.input',
  'session:read': 'externalApi.scope.read',
  'session:control': 'externalApi.scope.control',
} as const satisfies Record<ExternalApiScope, MessageKey>;

const EXPIRY_LABELS = {
  '7': 'externalApi.expiry.days7',
  '30': 'externalApi.expiry.days30',
  '90': 'externalApi.expiry.days90',
  '365': 'externalApi.expiry.days365',
  custom: 'externalApi.expiry.custom',
  none: 'externalApi.expiry.none',
} as const satisfies Record<ExpiryChoice, MessageKey>;

const BLOCKED = {
  name: 'externalApi.form.blocked.name',
  scope: 'externalApi.form.blocked.scope',
  date: 'externalApi.form.blocked.date',
  workspace: 'externalApi.form.blocked.workspace',
} as const satisfies Record<NonNullable<ReturnType<typeof formBlocker>>, MessageKey>;

function Radio({ name, value, checked, onPick, children }: { name: string; value: string; checked: boolean; onPick: () => void; children: ReactNode }) {
  return <label className="external-api-radio"><input type="radio" name={name} value={value} checked={checked} onChange={onPick} />{children}</label>;
}

const toggled = <T,>(items: T[], item: T): T[] => (items.includes(item) ? items.filter((one) => one !== item) : [...items, item]);

export function ExternalApiTokenForm({ workspaces, now, busy, onIssue, onCancel }: {
  workspaces: ExternalApiTokenList['workspaces'];
  now: number;
  busy: boolean;
  onIssue: (input: ExternalApiIssueInput) => void;
  onCancel: () => void;
}) {
  const [form, setForm] = useState(createTokenForm);
  const update = (patch: Partial<typeof form>) => setForm((current) => ({ ...current, ...patch }));
  const blocker = formBlocker(form, now);

  return (
    <form
      className="external-api-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocker && !busy) onIssue(issueInputOf(form, Date.now()));
      }}
    >
      <Field label={t('externalApi.form.name')} htmlFor="external-api-name" help={t('externalApi.form.nameHelp')}>
        <TextInput id="external-api-name" value={form.name} maxLength={64} autoComplete="off" autoFocus onChange={(event) => update({ name: event.target.value })} />
      </Field>

      <fieldset>
        <legend>{t('externalApi.form.scopes')}</legend>
        {EXTERNAL_API_SCOPES.map((scope) => (
          <Checkbox key={scope} name="external-api-scope" value={scope} checked={form.scopes.includes(scope)} onChange={() => update({ scopes: toggled(form.scopes, scope) })}>
            <span><code>{scope}</code><span className="external-api-help">{t(SCOPE_HELP[scope])}</span></span>
          </Checkbox>
        ))}
      </fieldset>

      <fieldset>
        <legend>{t('externalApi.form.expiry')}</legend>
        <div className="external-api-choices">
          {EXPIRY_CHOICES.map((choice) => (
            <Radio key={choice} name="external-api-expiry" value={choice} checked={form.expiry === choice} onPick={() => update({ expiry: choice })}>{t(EXPIRY_LABELS[choice])}</Radio>
          ))}
        </div>
        {form.expiry === 'custom' && (
          <TextInput type="date" className="external-api-date" aria-label={t('externalApi.expiry.custom')} value={form.expiryDate} onChange={(event) => update({ expiryDate: event.target.value })} />
        )}
        {form.expiry === 'none' && (
          <p className="mcp-control-warning"><Icon name="alert" size={14} /><span>{t('externalApi.form.noExpiryWarning')}</span></p>
        )}
      </fieldset>

      <fieldset>
        <legend>{t('externalApi.form.range')}</legend>
        <Radio name="external-api-range" value="all" checked={form.range === 'all'} onPick={() => update({ range: 'all' })}>
          <span>{t('externalApi.range.all')}<span className="external-api-help">{t('externalApi.form.rangeAllHelp')}</span></span>
        </Radio>
        <Radio name="external-api-range" value="chosen" checked={form.range === 'chosen'} onPick={() => update({ range: 'chosen' })}>{t('externalApi.form.rangeChosen')}</Radio>
        {form.range === 'chosen' && (
          <div className="external-api-workspaces">
            {workspaces.map(({ id, name }) => (
              <Checkbox key={id} name="external-api-workspace" value={id} checked={form.workspaceIds.includes(id)} onChange={() => update({ workspaceIds: toggled(form.workspaceIds, id) })}>{name}</Checkbox>
            ))}
          </div>
        )}
      </fieldset>

      <details className="external-api-fold">
        <summary>{t('externalApi.form.advanced')}</summary>
        <Field label={t('externalApi.form.rate')} htmlFor="external-api-rate" help={t('externalApi.form.rateHelp')}>
          <Select id="external-api-rate" value={form.ratePerMinute} onChange={(event) => update({ ratePerMinute: Number(event.target.value) })}>
            {RATE_CHOICES.map((rate) => <option key={rate} value={rate}>{rate}</option>)}
          </Select>
        </Field>
      </details>

      <div className="mcp-control-actions external-api-submit">
        {blocker && <span id="external-api-blocked" className="external-api-blocked" role="status">{t(BLOCKED[blocker])}</span>}
        <Button size="md" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button size="md" type="submit" variant="primary" disabled={blocker !== null || busy} aria-describedby={blocker ? 'external-api-blocked' : undefined}>{t('externalApi.form.issue')}</Button>
      </div>
    </form>
  );
}
