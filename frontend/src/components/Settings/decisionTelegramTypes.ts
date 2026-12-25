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

// IR-TGS-001: what /api/decision-telegram/session-chat answers and takes.
export interface TelegramChatSession {
  sessionKey: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  role: 'lead' | 'coordinator' | null;
  state: 'working' | 'awaiting_input' | 'idle' | 'no_agent';
  allowed: boolean;
}

export interface TelegramSessionChatState {
  enabled: boolean;
  /** Missing in the answer of a server from before #494 and #495, where both are off. */
  receiveFiles?: boolean;
  sendFiles?: boolean;
  connection: TelegramConnection;
  /** A bot token and a chat id are stored. */
  ready: boolean;
  /** In workspace and tab order. */
  sessions: TelegramChatSession[];
}

export interface TelegramSessionChatUpdate {
  enabled?: boolean;
  receiveFiles?: boolean;
  sendFiles?: boolean;
  /** The full list of the allowed session keys. */
  allowed?: string[];
  lang?: string;
}
