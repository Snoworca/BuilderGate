// Asks the app to show Settings, where the messenger folders are chosen (carried finding of FR-MSG-030 AC-16).
// @req FR-MSG-030 AC-16
export const MESSENGER_OPEN_SETTINGS_EVENT = 'buildergate:messenger-open-settings';

export function openMessengerSettings(): void {
  window.dispatchEvent(new window.Event(MESSENGER_OPEN_SETTINGS_EVENT));
}
