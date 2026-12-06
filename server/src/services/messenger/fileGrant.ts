// @req SEC-MSG-002 AC-2 AC-3 AC-4 AC-9
// The file grant (contract §3): servers have no login on each other, so the HTTP file address needs the smallest grant
// that can be checked. A grant is base64url {v: 1, room, id, node, jti, exp} plus an HMAC-SHA256 over it under the
// fileGrantKey of keys.json, valid 10 minutes. The issuing server keeps each random jti with the node it was issued to in
// a Map until exp and accepts it once. It says that a node is a member of a room, nothing about a person.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const FILE_GRANT_TTL_MS = 600_000;
/** The scheme of the Authorization header that carries a grant; a grant travels nowhere else. */
export const FILE_GRANT_SCHEME = 'BG-File';

export interface FileGrantClaims {
  v: 1;
  room: string;
  id: string;
  node: string;
  jti: string;
  exp: number;
}

export type FileGrantRefusal = 'GRANT_INVALID' | 'GRANT_EXPIRED' | 'GRANT_MISMATCH' | 'GRANT_SPENT';

export interface FileGrants {
  issue(input: { room: string; id: string; node: string }): { token: string; exp: number };
  /** Verifies the token against room and file and spends its jti; answers the node it was issued to. */
  spend(token: string, expect: { room: string; id: string }): { ok: true; node: string } | { ok: false; code: FileGrantRefusal };
  /** Issued grants not spent and not expired yet. */
  pending(): number;
}

const mac = (secret: Uint8Array, payload: string) => createHmac('sha256', secret).update(payload, 'utf8').digest();

export function signFileGrant(secret: Uint8Array, claims: FileGrantClaims): string {
  const { v, room, id, node, jti, exp } = claims;
  const payload = Buffer.from(JSON.stringify({ v, room, id, node, jti, exp }), 'utf8').toString('base64url');
  return `${payload}.${mac(secret, payload).toString('base64url')}`;
}

/** @req SEC-MSG-002 AC-3: the MAC is compared in constant time; the claims are read by shape. */
export function verifyFileGrant(secret: Uint8Array, token: string, now: number):
  { ok: true; claims: FileGrantClaims } | { ok: false; code: 'GRANT_INVALID' | 'GRANT_EXPIRED' } {
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, code: 'GRANT_INVALID' };
  const [payload, presented] = parts as [string, string];
  const expected = mac(secret, payload);
  const given = Buffer.from(presented, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, code: 'GRANT_INVALID' };
  const claims = parseClaims(Buffer.from(payload, 'base64url').toString('utf8'));
  if (!claims) return { ok: false, code: 'GRANT_INVALID' };
  if (claims.exp <= now) return { ok: false, code: 'GRANT_EXPIRED' };
  return { ok: true, claims };
}

export function createFileGrants(deps: { secret: () => Uint8Array; now: () => number; randomJti?: () => string }): FileGrants {
  const randomJti = deps.randomJti ?? (() => randomBytes(16).toString('base64url'));
  /** @req SEC-MSG-002 AC-4: jti -> the node it was issued to, until exp. */
  const issued = new Map<string, { node: string; exp: number }>();
  const prune = (now: number) => {
    for (const [jti, entry] of issued) if (entry.exp <= now) issued.delete(jti);
  };
  return {
    issue({ room, id, node }) {
      const now = deps.now();
      prune(now);
      const jti = randomJti();
      const exp = now + FILE_GRANT_TTL_MS;
      issued.set(jti, { node, exp });
      return { token: signFileGrant(deps.secret(), { v: 1, room, id, node, jti, exp }), exp };
    },
    spend(token, expect) {
      const now = deps.now();
      prune(now);
      const verified = verifyFileGrant(deps.secret(), token, now);
      if (!verified.ok) return verified;
      const { claims } = verified;
      if (claims.room !== expect.room || claims.id !== expect.id) return { ok: false, code: 'GRANT_MISMATCH' };
      const entry = issued.get(claims.jti);
      if (!entry || entry.node !== claims.node) return { ok: false, code: 'GRANT_SPENT' };
      issued.delete(claims.jti);
      return { ok: true, node: claims.node };
    },
    pending: () => issued.size,
  };
}

function parseClaims(text: string): FileGrantClaims | null {
  const value = parseJson(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const strings = [record.room, record.id, record.node, record.jti];
  if (record.v !== 1 || !strings.every((field) => typeof field === 'string' && field !== '')) return null;
  if (typeof record.exp !== 'number' || !Number.isFinite(record.exp)) return null;
  return { v: 1, room: record.room as string, id: record.id as string, node: record.node as string, jti: record.jti as string, exp: record.exp };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
