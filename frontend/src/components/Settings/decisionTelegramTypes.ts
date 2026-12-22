// IR-DEC-009 AC-1 AC-2: what /api/decision-telegram answers and takes.
export interface DecisionTelegramState {
  enabled: boolean;
  botTokenSet: boolean;
  botTokenHint: string;
  chatId: string;
  connection: { state: 'off' | 'connecting' | 'connected' | 'error'; error: string | null };
}

export interface DecisionTelegramUpdate {
  enabled?: boolean;
  botToken?: string;
  clearBotToken?: boolean;
  chatId?: string;
  lang?: string;
}
