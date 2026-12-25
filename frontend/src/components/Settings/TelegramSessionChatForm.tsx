// IR-TGS-001, SEC-TGS-001: giving work to sessions from Telegram, under the form that stores the bot and the chat.
import { useEffect, useState, type ReactNode } from 'react';
import { Button, Checkbox, Chip, Switch, TextInput, type ChipTone } from '../ui';
import { activeLanguage, t, tn } from '../../i18n/i18n.ts';
import type { MessageKey } from '../../i18n/i18n.ts';
import { decisionTelegramApi } from '../../services/api.ts';
import { connectionPollMs, type TelegramChatSession, type TelegramConnection, type TelegramSessionChatState } from './decisionTelegramTypes.ts';
import { normalizeSettingsQuery } from './settingsSearch.ts';
import { TelegramConnectionLine } from './TelegramConnectionLine.tsx';
import { useServerSettings } from './useServerSettings.ts';
import '../UsageLimits/UsageLimits.css';

const STATE_CHIPS = {
  working: { tone: 'accent', label: 'settings.decision.telegramSession.stateWorking' },
  awaiting_input: { tone: 'warn', label: 'settings.decision.telegramSession.stateAwaitingInput' },
  idle: { tone: 'ok', label: 'settings.decision.telegramSession.stateIdle' },
  no_agent: { tone: 'neutral', label: 'settings.decision.telegramSession.stateNoAgent' },
} as const satisfies Record<TelegramChatSession['state'], { tone: ChipTone; label: MessageKey }>;

const SWITCHES = ['enabled', 'receiveFiles', 'sendFiles'] as const;
type SwitchName = typeof SWITCHES[number];

function missingAccountKey(botTokenSet: boolean | undefined, chatId: string | undefined): MessageKey {
  if (botTokenSet && !chatId) return 'settings.decision.telegramSession.missingChat';
  if (!botTokenSet && chatId) return 'settings.decision.telegramSession.missingToken';
  return 'settings.decision.telegramSession.missingBoth';
}

function byWorkspace(sessions: readonly TelegramChatSession[]) {
  const groups = new Map<string, { name: string; sessions: TelegramChatSession[] }>();
  for (const session of sessions) {
    const group = groups.get(session.workspaceId);
    if (group) group.sessions.push(session);
    else groups.set(session.workspaceId, { name: session.workspaceName, sessions: [session] });
  }
  return [...groups];
}

interface Props {
  /** What the form above has stored; undefined until it is read. */
  botTokenSet: boolean | undefined;
  chatId: string | undefined;
  /** The connection state the form above shows, which is not said twice. */
  shownConnection: TelegramConnection['state'] | undefined;
}

// @req IR-TGS-001 AC-1 AC-2 AC-4 AC-5 AC-6
export function TelegramSessionChatForm({ botTokenSet, chatId, shownConnection }: Props) {
  /** What was changed here and not saved: laid over the server's state, so a refresh does not undo it. */
  const [switched, setSwitched] = useState<Partial<Record<SwitchName, boolean>>>({});
  const [marks, setMarks] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [query, setQuery] = useState('');
  const isOn = (state: TelegramSessionChatState, name: SwitchName) => switched[name] ?? state[name] ?? false;
  const { state, error, busy, saved, markChanged, refresh, write } = useServerSettings(
    decisionTelegramApi.getSessionChat,
    (current) => (isOn(current, 'enabled') ? connectionPollMs(current.connection) : null),
  );

  useEffect(() => { if (chatId !== undefined) refresh(); }, [refresh, botTokenSet, chatId]);

  if (!state) return <div>{error !== null ? <div className="usage-error" role="alert">{error}</div> : t('usage.form.loading')}</div>;

  const enabled = isOn(state, 'enabled');
  const receiveFiles = isOn(state, 'receiveFiles');
  const sendFiles = isOn(state, 'sendFiles');
  const isAllowed = (session: TelegramChatSession) => marks.get(session.sessionKey) ?? session.allowed;
  const allowed = state.sessions.filter(isAllowed).map((session) => session.sessionKey);

  const toggle = (name: SwitchName, on: boolean) => { markChanged(); setSwitched((current) => ({ ...current, [name]: on })); };
  const mark = (sessionKey: string, on: boolean) => { markChanged(); setMarks((current) => new Map(current).set(sessionKey, on)); };
  const save = async () => {
    const answer = await write(() => decisionTelegramApi.saveSessionChat({ enabled, receiveFiles, sendFiles, allowed, lang: activeLanguage() }));
    if (!answer) return;
    // Only what was changed while the save ran is still unsaved.
    const stored = new Map(answer.sessions.map((session) => [session.sessionKey, session.allowed]));
    setMarks((current) => new Map([...current].filter(([key, on]) => stored.has(key) && stored.get(key) !== on)));
    setSwitched((current) => Object.fromEntries(SWITCHES.filter((name) => name in current && current[name] !== (answer[name] ?? false)).map((name) => [name, current[name]])));
  };

  return (
    <div className="usage-channel" data-testid="telegram-session-form">
      <div className="usage-channel-head">
        <Switch data-testid="telegram-session-enabled" checked={enabled} onChange={(e) => { toggle('enabled', e.target.checked); if (e.target.checked) refresh(); }}>{t('settings.decision.telegramSession.switch')}</Switch>
        <SwitchState on={enabled} testId="telegram-session-enabled-state" />
      </div>
      <p className="usage-help">{t('settings.decision.telegramSession.help')}</p>
      {/* @req SEC-TGS-001 AC-4 */}
      <div className="settings-telegram-notice" data-testid="telegram-session-notice">
        <b>{t('settings.decision.telegramSession.noticeTitle')}</b>
        <ul>
          <li>{t('settings.decision.telegramSession.noticeServers')}</li>
          <li>{t('settings.decision.telegramSession.noticeAccounts')}</li>
          <li>{t('settings.decision.telegramSession.noticeUnknown')}</li>
        </ul>
      </div>
      {!state.ready && <div className="usage-test-result settings-telegram-warn" role="status" data-testid="telegram-session-missing">{t(missingAccountKey(botTokenSet, chatId))}</div>}
      {/* @req SEC-TGS-001 AC-7 */}
      <div className="settings-telegram-files">
        {!enabled && <p className="settings-telegram-files-need" data-testid="telegram-session-files-need">{t('settings.decision.telegramSession.filesNeedSwitch')}</p>}
        <FileSwitch testId="telegram-session-receive-files" label={t('settings.decision.telegramSession.receiveFiles')} on={receiveFiles} disabled={!enabled} onToggle={(on) => toggle('receiveFiles', on)}>
          <p className="usage-help">{t('settings.decision.telegramSession.receiveFilesHelp')}</p>
          {/* @req IR-TGS-001 AC-7 */}
          <p className="usage-help">{t('settings.decision.telegramSession.receiveFilesTip')}</p>
        </FileSwitch>
        <FileSwitch testId="telegram-session-send-files" label={t('settings.decision.telegramSession.sendFiles')} on={sendFiles} disabled={!enabled} onToggle={(on) => toggle('sendFiles', on)}>
          <p className="usage-help">{t('settings.decision.telegramSession.sendFilesHelp')}</p>
          <div className="settings-telegram-notice" data-testid="telegram-session-send-files-notice">
            <b>{t('settings.decision.telegramSession.noticeTitle')}</b>
            <ul>
              <li>{t('settings.decision.telegramSession.sendFilesLeave')}</li>
              <li>{t('settings.decision.telegramSession.sendFilesTypes')}</li>
              <li>{t('settings.decision.telegramSession.sendFilesSource')}</li>
            </ul>
          </div>
        </FileSwitch>
      </div>
      {enabled && (
        <>
          <div className="settings-telegram-list-head">
            <b>{t('settings.decision.telegramSession.listTitle')}</b>
            <span aria-live="polite" data-testid="telegram-session-count">{tn('settings.decision.telegramSession.allowed', allowed.length)}</span>
          </div>
          <TextInput type="search" data-testid="telegram-session-search" value={query} placeholder={t('settings.decision.telegramSession.searchPlaceholder')} aria-label={t('settings.decision.telegramSession.searchLabel')} onChange={(e) => setQuery(e.target.value)} />
          <SessionList sessions={state.sessions} query={query} isAllowed={isAllowed} onMark={mark} />
          <p className="usage-help settings-telegram-list-help">{t('settings.decision.telegramSession.listHelp')}</p>
          {allowed.length === 0 && <div className="usage-test-result settings-telegram-warn" role="status" data-testid="telegram-session-none">{t('settings.decision.telegramSession.noneAllowed')}</div>}
        </>
      )}
      {enabled && state.enabled && state.connection.state !== shownConnection && <TelegramConnectionLine connection={state.connection} testId="telegram-session-connection" />}
      {error !== null && <div className="usage-error" role="alert">{error}</div>}
      <div className="usage-actions">
        {saved && <span className="usage-saved" role="status">{t('usage.form.saved')}</span>}
        <Button variant="primary" size="md" data-testid="telegram-session-save" disabled={busy || (enabled && !state.ready)} onClick={() => void save()}>{t('common.save')}</Button>
      </div>
    </div>
  );
}

/** The state as a word beside the switch; the switch itself says it to a screen reader. */
function SwitchState({ on, testId }: { on: boolean; testId: string }) {
  return <span aria-hidden="true" data-testid={testId}><Chip tone={on ? 'ok' : 'neutral'}>{on ? t('settings.decision.telegramSession.switchOn') : t('settings.decision.telegramSession.switchOff')}</Chip></span>;
}

interface FileSwitchProps {
  testId: string;
  label: string;
  on: boolean;
  disabled: boolean;
  onToggle: (on: boolean) => void;
  children: ReactNode;
}

// @req IR-TGS-001 AC-6
function FileSwitch({ testId, label, on, disabled, onToggle, children }: FileSwitchProps) {
  return (
    <div className="settings-telegram-file">
      <div className="usage-channel-head">
        <Switch data-testid={testId} checked={on} disabled={disabled} onChange={(e) => onToggle(e.target.checked)}>{label}</Switch>
        <SwitchState on={on} testId={`${testId}-state`} />
      </div>
      {children}
    </div>
  );
}

interface SessionListProps {
  sessions: readonly TelegramChatSession[];
  query: string;
  isAllowed: (session: TelegramChatSession) => boolean;
  onMark: (sessionKey: string, on: boolean) => void;
}

// @req IR-TGS-001 AC-2
function SessionList({ sessions, query, isAllowed, onMark }: SessionListProps) {
  const needle = normalizeSettingsQuery(query);
  const found = sessions.filter((session) => [session.workspaceName, session.name].some((text) => normalizeSettingsQuery(text).includes(needle)));
  if (found.length === 0) return <p className="usage-help settings-telegram-list-help">{sessions.length === 0 ? t('sessionBoard.noSessions.title') : t('sessionsTab.noMatch')}</p>;
  return (
    <div className="settings-telegram-list">
      {byWorkspace(found).map(([workspaceId, group]) => (
        <div key={workspaceId} role="group" aria-label={group.name}>
          <div className="settings-telegram-workspace" aria-hidden="true">{group.name}</div>
          {group.sessions.map((session) => (
            <Checkbox key={session.sessionKey} className="settings-telegram-session" data-session-key={session.sessionKey} checked={isAllowed(session)} onChange={(e) => onMark(session.sessionKey, e.target.checked)}>
              <span className="settings-telegram-name">{session.name}</span>
              <span className="settings-telegram-chips">
                {session.role === 'lead' && <Chip className="settings-telegram-lead">{t('sessionRole.lead.label')}</Chip>}
                {session.role === 'coordinator' && <Chip>{t('settings.decision.telegramSession.coordinator')}</Chip>}
                <Chip tone={STATE_CHIPS[session.state].tone}>{t(STATE_CHIPS[session.state].label)}</Chip>
              </span>
            </Checkbox>
          ))}
        </div>
      ))}
    </div>
  );
}
