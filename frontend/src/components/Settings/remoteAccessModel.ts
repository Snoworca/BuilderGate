// The remote access (WireGuard) card's pure parts: the form draft, what a save sends, the state
// label, why a device cannot be added, and how a last connection time reads.
import type { MessageKey } from '../../i18n/i18n.ts';
import type { ChipTone } from '../ui/uiClasses.ts';
import type { RemoteAccessSettingsPatch, RemoteAccessState, RemoteAccessStatus } from '../../types/remoteAccess.ts';

// @req FR-WG-001 AC-1
export const REMOTE_ACCESS_DEFAULT_PORT = 51820;
const PORT_MIN = 1024;
const PORT_MAX = 65535;
export const DEVICE_NAME_MAX = 40;

// @req FR-WG-001 AC-6
export function parseListenPort(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return port >= PORT_MIN && port <= PORT_MAX ? port : null;
}

export interface RemoteAccessDraft {
  enabled: boolean;
  /** Kept as typed so a half-typed number is not rewritten under the cursor. */
  listenPort: string;
  endpointHost: string;
  tunnelOnly: boolean;
}

export function draftFromStatus(status: RemoteAccessStatus): RemoteAccessDraft {
  return {
    enabled: status.enabled,
    listenPort: String(status.listenPort),
    endpointHost: status.endpointHost,
    tunnelOnly: status.tunnelOnly,
  };
}

// @req FR-WG-001 AC-6
// @req FR-WG-003 AC-3
/** The fields that differ from the saved status; `port` when the typed port is not one. */
export function settingsPatch(
  draft: RemoteAccessDraft,
  status: RemoteAccessStatus,
): { ok: true; patch: RemoteAccessSettingsPatch } | { ok: false; error: 'port' } {
  const port = parseListenPort(draft.listenPort);
  if (port === null) return { ok: false, error: 'port' };
  const patch: RemoteAccessSettingsPatch = {};
  if (draft.enabled !== status.enabled) patch.enabled = draft.enabled;
  if (port !== status.listenPort) patch.listenPort = port;
  const host = draft.endpointHost.trim();
  if (host !== status.endpointHost) patch.endpointHost = host;
  if (draft.tunnelOnly !== status.tunnelOnly) patch.tunnelOnly = draft.tunnelOnly;
  return { ok: true, patch };
}

const STATE_VIEW = {
  off: { key: 'settings.remoteAccess.state.off', tone: 'neutral' },
  starting: { key: 'settings.remoteAccess.state.starting', tone: 'warn' },
  running: { key: 'settings.remoteAccess.state.running', tone: 'ok' },
  error: { key: 'settings.remoteAccess.state.error', tone: 'danger' },
} as const satisfies Record<RemoteAccessState, { key: MessageKey; tone: ChipTone }>;

// @req FR-WG-001 AC-3
export function remoteAccessStateView(status: RemoteAccessStatus): { key: MessageKey; tone: ChipTone; detail: string | null } {
  const view = STATE_VIEW[status.state] ?? STATE_VIEW.off;
  return { key: view.key, tone: view.tone, detail: status.state === 'error' ? status.error : null };
}

// @req FR-WG-002 AC-3
/** Why a device cannot be added right now, or null when it can. */
export function addDeviceBlockKey(status: RemoteAccessStatus): MessageKey | null {
  if (!status.sidecarAvailable) return 'settings.remoteAccess.noSidecar';
  if (status.endpointHost.trim() === '') return 'apiError.REMOTE_ACCESS_ENDPOINT_REQUIRED';
  return null;
}

// @req FR-WG-002 AC-1
export function normalizeDeviceName(name: string): string | null {
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= DEVICE_NAME_MAX ? trimmed : null;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// @req FR-WG-002 AC-4
/** Relative within a day, the full date and time after that; null when the device never connected. */
export function formatLastHandshake(iso: string | null, now: number, language: string): string | null {
  if (iso === null) return null;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  const ago = Math.max(0, now - at);
  if (ago >= DAY) return new Date(at).toLocaleString(language);
  const relative = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
  if (ago < MINUTE) return relative.format(0, 'second');
  if (ago < HOUR) return relative.format(-Math.floor(ago / MINUTE), 'minute');
  return relative.format(-Math.floor(ago / HOUR), 'hour');
}

// @req FR-WG-002 AC-1
/** The QR is drawn as an image, so nothing in the SVG can run in the page. */
export function qrImageSrc(svg: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}
