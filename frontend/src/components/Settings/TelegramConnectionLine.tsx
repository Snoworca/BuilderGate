import { t } from '../../i18n/i18n.ts';
import type { TelegramConnection } from './decisionTelegramTypes.ts';

const OTHER_RECEIVER = /terminated by other getUpdates|webhook is active/i;

// @req IR-DEC-009 AC-1 AC-5
export function TelegramConnectionLine({ connection, testId }: { connection: TelegramConnection; testId: string }) {
  if (connection.state === 'error') {
    const reason = connection.error ?? '';
    return (
      <div className="usage-test-result fail" role="status" data-testid={testId}>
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
  return <div className={`usage-test-result ${connection.state === 'connected' ? 'ok' : ''}`} role="status" data-testid={testId}>{words}</div>;
}
