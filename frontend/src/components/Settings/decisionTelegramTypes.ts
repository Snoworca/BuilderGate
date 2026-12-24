// IR-DEC-009 AC-1 AC-2: what /api/decision-telegram answers and takes.
export interface TelegramConnection { state: 'off' | 'connecting' | 'connected' | 'error'; error: string | null }

const CONNECTING_POLL_MS = 2_000;
const WATCH_POLL_MS = 10_000;

/** How often a form that shows the connection reads it again. */
export const connectionPollMs = (connection: TelegramConnection) => (connection.state === 'connecting' ? CONNECTING_POLL_MS : WATCH_POLL_MS);

export interface DecisionTelegramState {
  enabled: boolean;
  botTokenSet: boolean;
  botTokenHint: string;
  chatId: string;
  connection: TelegramConnection;
}

export interface DecisionTelegramUpdate {
  enabled?: boolean;
  botToken?: string;
  clearBotToken?: boolean;
  chatId?: string;
  lang?: string;
}
