// @req FR-MSG-026 AC-5 FR-MSG-027 AC-7
// The messenger settings in Settings. Each change is saved at once through the messenger settings
// API, not through the page's Save button: these settings live in data/messenger/settings.json.
import { useEffect, useState } from 'react';
import { messengerApi } from '../../services/api';
import type { MessengerSettingsView } from '../Messenger/messengerTypes.ts';
import { t } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon';
import { Field, Spinner, Switch } from '../ui';

const errorText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

export function MessengerCard({ order, hidden }: { order?: number; /** FR-UIDS-027 AC-1: left out by the settings search. */ hidden?: boolean } = {}) {
  const [settings, setSettings] = useState<MessengerSettingsView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    messengerApi.settings()
      .then((view) => { if (active) setSettings(view); })
      .catch((reason) => { if (active) setError(errorText(reason)); });
    return () => { active = false; };
  }, []);

  // The switch reads "suggest moving", the stored key "hide": it shows what the server answered.
  const setSuggestMove = async (suggest: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setSettings(await messengerApi.patchSettings({ hideMoveSuggestion: !suggest }));
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-card" data-testid="messenger-card" data-settings-card="messenger" hidden={hidden || undefined} style={order === undefined ? undefined : { order }}>
      <div className="settings-card-header">
        <span className="settings-card-icon"><Icon name="chat" size={18} /></span>
        <div className="settings-card-heading">
          <h3>{t('settings.messenger.title')}</h3>
          <p>{t('settings.messenger.description')}</p>
        </div>
      </div>
      <div className="settings-card-body">
        {settings === null && error === null && <span className="settings-qr-status" role="status"><Spinner />{t('settings.messenger.loading')}</span>}
        {settings !== null && (
          <Field
            className="settings-field-row settings-check-row"
            label={(
              <Switch
                data-testid="settings-messenger-move-suggestion"
                checked={!settings.hideMoveSuggestion}
                disabled={busy}
                onChange={(event) => void setSuggestMove(event.target.checked)}
              >
                {t('settings.messenger.moveSuggestion')}
              </Switch>
            )}
            help={t('settings.messenger.moveSuggestionHelp')}
            error={error ?? undefined}
          >
            {null}
          </Field>
        )}
        {settings === null && error !== null && <span className="ui-field-error" role="alert">{error}</span>}
      </div>
    </section>
  );
}
