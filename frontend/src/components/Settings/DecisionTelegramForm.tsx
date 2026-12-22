// IR-DEC-009 AC-4 AC-5: answering decision requests in Telegram, on the decision card of the settings page.
import { useEffect, useRef, useState } from 'react';
import { Button, Field, Switch, TextInput } from '../ui';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import { decisionTelegramApi } from '../../services/api.ts';
import type { DecisionTelegramState, DecisionTelegramUpdate } from './decisionTelegramTypes.ts';
import '../UsageLimits/UsageLimits.css';

const CONNECTING_POLL_MS = 2_000;
const WATCH_POLL_MS = 10_000;
/** Private chats only: a group has a negative number. */
const PRIVATE_CHAT = /^[1-9]\d{0,19}$/;
const OTHER_RECEIVER = /terminated by other getUpdates|webhook is active/i;

const errorText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

interface Draft { enabled: boolean; botToken: string; chatId: string }

export function DecisionTelegramForm() {
  const [state, setState] = useState<DecisionTelegramState | null>(null);
  const [draft, setDraft] = useState<Draft>({ enabled: false, botToken: '', chatId: '' });
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  /** Counts the changes made here, so a read that began before one does not show the older state. */
  const changes = useRef(0);

  useEffect(() => {
    decisionTelegramApi.get()
      .then((loaded) => { setState(loaded); setDraft({ enabled: loaded.enabled, botToken: '', chatId: loaded.chatId }); })
      .catch((reason: unknown) => setError(errorText(reason)));
  }, []);

  const connection = state?.connection.state;
  useEffect(() => {
    if (connection === undefined || connection === 'off') return undefined;
    const timer = setInterval(() => {
      const before = changes.current;
      decisionTelegramApi.get().then((loaded) => { if (before === changes.current) setState(loaded); }).catch(() => undefined);
    }, connection === 'connecting' ? CONNECTING_POLL_MS : WATCH_POLL_MS);
    return () => clearInterval(timer);
  }, [connection]);

  if (!state) return <div>{error !== null ? <div className="usage-error" role="alert">{error}</div> : t('usage.form.loading')}</div>;

  const patch = (changed: Partial<Draft>) => { setSaved(false); setDraft({ ...draft, ...changed }); };
  const chatInvalid = draft.chatId.trim() !== '' && !PRIVATE_CHAT.test(draft.chatId.trim());
  const incomplete = draft.enabled && (draft.chatId.trim() === '' || (!state.botTokenSet && draft.botToken.trim() === ''));

  const send = async (update: DecisionTelegramUpdate, after: Partial<Draft>) => {
    setBusy(true);
    setError(null);
    changes.current += 1;
    try {
      setState(await decisionTelegramApi.saveSettings(update));
      setDraft((current) => ({ ...current, ...after }));
      return true;
    } catch (reason) {
      setError(errorText(reason));
      return false;
    } finally {
      changes.current += 1;
      setBusy(false);
    }
  };
  const save = async () => {
    setSaved(await send({ enabled: draft.enabled, botToken: draft.botToken.trim(), chatId: draft.chatId.trim(), lang: activeLanguage() }, { botToken: '' }));
  };
  const clearToken = () => send({ enabled: false, clearBotToken: true }, { enabled: false });

  // @req IR-DEC-009 AC-3
  const test = async () => {
    setBusy(true);
    const time = new Date().toLocaleTimeString(activeLanguage());
    const failed = (reason: string) => ({ ok: false, text: t('usage.test.failed', { time, error: reason }) });
    try {
      const result = await decisionTelegramApi.test({ botToken: draft.botToken.trim(), chatId: draft.chatId.trim(), lang: activeLanguage() });
      setOutcome(result.ok ? { ok: true, text: t('settings.decision.telegram.testSent', { time }) } : failed(result.error ?? ''));
    } catch (reason) {
      setOutcome(failed(errorText(reason)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="usage-channel" data-testid="decision-telegram-form">
      <div className="usage-channel-head">
        <Switch data-testid="decision-telegram-enabled" checked={draft.enabled} onChange={(e) => patch({ enabled: e.target.checked })}>{t('settings.decision.telegram.switch')}</Switch>
        <Button size="sm" variant="secondary" data-testid="decision-telegram-test" disabled={busy || chatInvalid} onClick={() => void test()}>{t('usage.test.send')}</Button>
      </div>
      <p className="usage-help">{t('settings.decision.telegram.notice')}</p>
      <Field label={t('usage.channel.botToken')} htmlFor="decision-telegram-token"
        help={state.botTokenSet ? t('usage.channel.stored', { hint: state.botTokenHint }) : t('settings.decision.telegram.botHelp')}>
        <div className="usage-secret">
          <TextInput id="decision-telegram-token" data-testid="decision-telegram-token" mono type="password" autoComplete="off" value={draft.botToken} placeholder="123456:ABC-…" onChange={(e) => patch({ botToken: e.target.value })} />
          {state.botTokenSet && <Button size="sm" variant="secondary" data-testid="decision-telegram-clear" disabled={busy} onClick={() => void clearToken()}>{t('usage.channel.clear')}</Button>}
        </div>
      </Field>
      <Field label={t('usage.channel.chatId')} htmlFor="decision-telegram-chat" help={t('settings.decision.telegram.chatHelp')} error={chatInvalid ? t('settings.decision.telegram.chatInvalid') : undefined}>
        <TextInput id="decision-telegram-chat" data-testid="decision-telegram-chat" mono inputMode="numeric" value={draft.chatId} onChange={(e) => patch({ chatId: e.target.value })} />
      </Field>
      {outcome && <div className={`usage-test-result ${outcome.ok ? 'ok' : 'fail'}`} role="status">{outcome.text}</div>}
      <ConnectionLine connection={state.connection} />
      {error !== null && <div className="usage-error" role="alert">{error}</div>}
      <div className="usage-actions">
        {saved && <span className="usage-saved" role="status">{t('usage.form.saved')}</span>}
        <Button variant="primary" size="md" data-testid="decision-telegram-save" disabled={busy || chatInvalid || incomplete} onClick={() => void save()}>{t('common.save')}</Button>
      </div>
    </div>
  );
}

// @req IR-DEC-009 AC-1 AC-5
function ConnectionLine({ connection }: { connection: DecisionTelegramState['connection'] }) {
  if (connection.state === 'error') {
    const reason = connection.error ?? '';
    return (
      <div className="usage-test-result fail" role="status" data-testid="decision-telegram-connection">
        {t('settings.decision.telegram.error', { error: reason })}
        {OTHER_RECEIVER.test(reason) && <div>{t('settings.decision.telegram.otherReceiver')}</div>}
      </div>
    );
  }
  const words = {
    off: t('settings.decision.telegram.off'),
    connecting: t('settings.decision.telegram.connecting'),
    connected: t('settings.decision.telegram.connected'),
  }[connection.state];
  return <div className={`usage-test-result ${connection.state === 'connected' ? 'ok' : ''}`} role="status" data-testid="decision-telegram-connection">{words}</div>;
}
