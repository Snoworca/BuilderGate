/**
 * SEC-BGSTAB-010: how a /ws connection carries its login token. A browser cannot set headers on a
 * WebSocket, and an address ends up in logs and histories, so the token is offered as a subprotocol.
 * The answer picks the plain one and never repeats the token.
 */
export const WS_PROTOCOL = 'buildergate';
const TOKEN_PROTOCOL_PREFIX = 'bg.auth.';

/** SEC-BGSTAB-008: the login was ended by a logout or a password change. */
export const LOGIN_ENDED_CLOSE_CODE = 4401;

/** What a client offers; the browser's copy is frontend/src/utils/webSocketUrl.ts. */
export function wsLoginProtocols(token: string): string[] {
  return [WS_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`];
}

export function readWsLoginToken(protocolHeader: string | undefined): string | null {
  const offered = (protocolHeader ?? '').split(',').map((protocol) => protocol.trim());
  const token = offered.find((protocol) => protocol.startsWith(TOKEN_PROTOCOL_PREFIX));
  return token ? token.slice(TOKEN_PROTOCOL_PREFIX.length) : null;
}

export function selectWsProtocol(offered: Set<string>): string | false {
  return offered.has(WS_PROTOCOL) ? WS_PROTOCOL : false;
}
