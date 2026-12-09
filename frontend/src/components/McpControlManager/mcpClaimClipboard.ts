import { t } from '../../i18n/i18n.ts';

/**
 * The instruction an agent needs to bind its MCP connection to this session.
 * @req FR-MCP-025 AC-6
 */
export function claimClipboardText(claim: { sessionKey: string; claimCode: string }): string {
  return [
    t('mcp.session.claimClipboardLead'),
    `sessionKey: ${claim.sessionKey}`,
    `claimCode: ${claim.claimCode}`,
  ].join('\n');
}
