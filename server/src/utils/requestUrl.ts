/**
 * SEC-BGSTAB-002 (#502): the one reading of a request target.
 *
 * `new URL(req.url, base)` throws on a target or a Host header that is not a URL, and in an
 * 'upgrade' listener nothing catches it: one request without a login ended the process. The Host
 * header is not needed for a path and a query, so it is not used. The target is appended to a fixed
 * origin rather than resolved against it, so that '//x/ws' stays a path and never becomes a host.
 *
 * Answers null for a target that is not an address.
 */
const ORIGIN = 'http://request.invalid';

export function parseRequestUrl(target: string | undefined): URL | null {
  const written = target || '/';
  const absolute = written.startsWith('/') ? ORIGIN + written : written;
  return URL.canParse(absolute) ? new URL(absolute) : null;
}
