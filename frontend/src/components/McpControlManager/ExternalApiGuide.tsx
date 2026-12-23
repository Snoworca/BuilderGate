// FR-MCP-036 AC-5: how to call the external API of this server. It never knows a token: every example uses $BGX_TOKEN.
import { useState } from 'react';
import { Button } from '../ui';
import { copyTextToClipboard } from '../../utils/clipboardCopy.ts';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { apiBaseOf, EXTERNAL_API_ERROR_ROWS, guideCommands } from './externalApiModel';

type Command = keyof ReturnType<typeof guideCommands>;

const STEPS: ReadonlyArray<{ title: MessageKey; text: MessageKey; commands: ReadonlyArray<{ command: Command; label?: MessageKey }> }> = [
  { title: 'externalApi.guide.check', text: 'externalApi.guide.checkText', commands: [{ command: 'check' }] },
  {
    title: 'externalApi.guide.send',
    text: 'externalApi.guide.sendText',
    commands: [
      { command: 'named', label: 'externalApi.guide.sendNamed' },
      { command: 'lead', label: 'externalApi.guide.sendLead' },
      { command: 'paste', label: 'externalApi.guide.sendPaste' },
    ],
  },
  { title: 'externalApi.guide.read', text: 'externalApi.guide.readText', commands: [{ command: 'status' }, { command: 'output' }] },
  { title: 'externalApi.guide.control', text: 'externalApi.guide.controlText', commands: [{ command: 'control' }] },
];

const RULES: readonly MessageKey[] = ['externalApi.rule.none', 'externalApi.rule.key', 'externalApi.rule.name', 'externalApi.rule.range'];

export function ExternalApiGuide({ origin }: { origin: string }) {
  const [outcome, setOutcome] = useState<{ copied: string } | 'failed' | null>(null);
  const commands = guideCommands(origin);
  const copy = (text: string) => copyTextToClipboard(text).then(() => setOutcome({ copied: text }), () => setOutcome('failed'));
  const code = (text: string) => (
    <div className="external-api-secret" key={text}>
      <pre className="external-api-code">{text}</pre>
      <Button size="sm" icon={outcome !== 'failed' && outcome?.copied === text ? 'check' : 'copy'} onClick={() => void copy(text)}>{t('common.copy')}</Button>
    </div>
  );

  return (
    <div className="external-api-guide">
      <h3>{t('externalApi.guide.address')}</h3>
      {code(apiBaseOf(origin))}
      <p className="external-api-note">{t('externalApi.guide.variable')}</p>
      <p className="external-api-note">{t('externalApi.selfSigned')}</p>
      {outcome === 'failed' && <p role="alert" className="external-api-blocked">{t('mcp.common.copyFailed')}</p>}
      <ol className="external-api-steps">
        {STEPS.map((step) => (
          <li key={step.title}>
            <h3>{t(step.title)}</h3>
            <p className="external-api-note">{t(step.text)}</p>
            {step.commands.map(({ command, label }) => (
              <div key={command}>
                {label && <p className="external-api-note">{t(label)}</p>}
                {code(commands[command])}
              </div>
            ))}
          </li>
        ))}
      </ol>
      <h3>{t('externalApi.rule.title')}</h3>
      <ul className="external-api-rules">{RULES.map((rule) => <li key={rule}>{t(rule)}</li>)}</ul>
      <h3>{t('externalApi.error.title')}</h3>
      <dl className="external-api-errors">
        {EXTERNAL_API_ERROR_ROWS.map((row) => (
          <div key={row.code}>
            <dt>{row.status} <code>{row.code}</code></dt>
            <dd>{t(row.meaning)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
