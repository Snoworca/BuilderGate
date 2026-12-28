// FR-BGSTAB-034, SEC-BGSTAB-009: whether a request comes from a browser on this computer. Logging in
// without a password, skipping 2FA, setting the first password and the details of /health all ask
// here. The socket address alone is not enough:
//   - what comes out of the built-in WireGuard tunnel has a loopback address too;
//   - a reverse proxy on this computer makes every remote visitor look like loopback, so any
//     forwarding header refuses;
//   - a page on another site can make the browser send a request here (DNS rebinding, or a plain
//     cross-site fetch), so the Host and any Origin must also name this computer.
// A reverse proxy that adds no forwarding header and rewrites the Host cannot be told apart.
import { isLoopbackIp } from './bootstrapAccessPolicy.js';

export type RemoteReason = 'tunnel' | 'remote-address' | 'proxied' | 'host' | 'origin';
export type LocalLoginRefusal = 'disabled' | RemoteReason;

export interface RequestOrigin {
  remoteAddress: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  /** It came in through the built-in tunnel (utils/tunnelEntrance.ts). */
  viaTunnel?: boolean;
}

export interface LocalLoginRequest extends RequestOrigin {
  enabled: boolean;
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const PROXY_HEADER = new RegExp(`^(?:${[
  'x-forwarded.*', 'x-original-forwarded-for', 'forwarded', 'via', 'x-real-ip', 'x-client-ip', 'x-cluster-client-ip', 'true-client-ip',
  'cf-connecting-ip', 'cf-ray', 'fastly-client-ip', 'x-envoy-external-address', 'x-azure-clientip', 'tailscale-user-login',
].join('|')})$`);

function header(headers: RequestOrigin['headers'], name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** The hostname of a Host header value: `localhost:2222` → `localhost`, `[::1]:2222` → `[::1]`. */
function hostnameOf(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end === -1 ? trimmed : trimmed.slice(0, end + 1);
  }
  return trimmed.replace(/:\d+$/, '');
}

function isLocalOrigin(origin: string): boolean {
  try {
    return LOCAL_HOSTNAMES.has(new URL(origin).hostname.toLowerCase());
  } catch {
    return false; // includes the opaque origin "null"
  }
}

/** Why a request counts as remote, or null when it comes from a browser or tool on this computer. */
// @req SEC-BGSTAB-009 AC-1 AC-2 AC-3
export function whyRequestIsRemote(request: RequestOrigin): RemoteReason | null {
  if (request.viaTunnel) return 'tunnel';
  if (!isLoopbackIp(request.remoteAddress)) return 'remote-address';
  if (Object.keys(request.headers).some((name) => PROXY_HEADER.test(name))) return 'proxied';
  const host = header(request.headers, 'host');
  if (!host || !LOCAL_HOSTNAMES.has(hostnameOf(host))) return 'host';
  const origin = header(request.headers, 'origin');
  if (origin !== undefined && !isLocalOrigin(origin)) return 'origin';
  return null;
}

export function evaluateLocalLogin(request: LocalLoginRequest): { allowed: true } | { allowed: false; reason: LocalLoginRefusal } {
  if (!request.enabled) return { allowed: false, reason: 'disabled' };
  const reason = whyRequestIsRemote(request);
  return reason ? { allowed: false, reason } : { allowed: true };
}
