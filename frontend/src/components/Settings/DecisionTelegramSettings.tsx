import { useState } from 'react';
import { DecisionTelegramForm } from './DecisionTelegramForm.tsx';
import { TelegramSessionChatForm } from './TelegramSessionChatForm.tsx';
import type { DecisionTelegramState } from './decisionTelegramTypes.ts';

// @req IR-TGS-001 AC-1
/** The two Telegram forms of the decision card: the first stores the bot and the chat both use. */
export function DecisionTelegramSettings() {
  const [account, setAccount] = useState<DecisionTelegramState | null>(null);
  return (
    <div className="settings-telegram">
      <DecisionTelegramForm onState={setAccount} />
      <TelegramSessionChatForm botTokenSet={account?.botTokenSet} chatId={account?.chatId} shownConnection={account?.connection.state} />
    </div>
  );
}
