// FR-MCP-020 (#233): where the peer link settings live (server/data/mcp-peer-links.json, access
// keys encrypted with this installation's key) and the control behind GET/PUT /api/mcp-control/peers.
import fs from 'node:fs/promises';
import path from 'node:path';
import { publishStoreAtomically } from '../../utils/atomicStoreWrite.js';
import {
  DEFAULT_PEER_LINK_SETTINGS,
  PEER_INBOUND_SCOPE_CHOICES,
  PEER_TIMEOUT_RATIO,
  peerNodeNameFrom,
  replacedKeyHash,
  validatePeerLinkSettings,
  type PeerLinkEntry,
  type PeerLinkSettings,
} from './peerLinkSettings.js';

export const DEFAULT_PEER_LINK_DATA_PATH = './data/mcp-peer-links.json';

export interface PeerKeyCipher {
  encrypt(plaintext: string): string;
  decrypt(encrypted: string): string;
}

export interface PeerLinkFileStore {
  load(): Promise<PeerLinkSettings>;
  save(settings: PeerLinkSettings): Promise<void>;
}

export function createPeerLinkFileStore(options: {
  dataPath?: string;
  crypto: PeerKeyCipher;
  hostName: string;
  warn?: (event: Record<string, unknown>) => void;
}): PeerLinkFileStore {
  const dataPath = path.resolve(options.dataPath ?? DEFAULT_PEER_LINK_DATA_PATH);
  const warn = options.warn ?? ((event) => console.warn('[PeerLinkStore]', JSON.stringify(event)));
  const fallback: PeerLinkSettings = { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: peerNodeNameFrom(options.hostName) };

  // @req SEC-BGSTAB-007 AC-5: stored keys that did not open, written back as they were until a key is typed.
  const unreadable = new Map<string, string>();

  const decryptKey = (name: string, value: unknown): string => {
    if (typeof value !== 'string' || value === '') return '';
    try {
      return options.crypto.decrypt(value);
    } catch (error) {
      unreadable.set(name, value);
      // A file copied from another machine (or WSL vs Windows) cannot be read here: keep the link
      // and ask for the key again rather than drop the whole file.
      warn({ code: 'PEER_KEY_DECRYPT_FAILED', link: name, message: error instanceof Error ? error.message : String(error) });
      return '';
    }
  };

  return {
    load: async () => {
      const raw = await readJson(dataPath, warn);
      if (!raw) return { ...fallback };
      const links = Array.isArray(raw.links) ? raw.links.map((entry: Record<string, unknown>) => ({
        ...entry,
        accessKey: decryptKey(String(entry.name), entry.accessKeyEncrypted),
      })) : [];
      // Validation needs keys; a link whose key could not be read is checked with a placeholder
      // and then given back without one.
      const placeholder = links.map((entry: Record<string, unknown>) => ({ ...entry, accessKey: entry.accessKey || '-' }));
      const checked = validatePeerLinkSettings({ ...raw, links: placeholder }, fallback);
      if (!checked.ok) {
        warn({ code: 'PEER_SETTINGS_INVALID', path: dataPath, fieldErrors: checked.fieldErrors });
        return { ...fallback };
      }
      return {
        ...checked.settings,
        links: checked.settings.links.map((entry, index) => ({ ...entry, accessKey: String(links[index]?.accessKey ?? '') })),
      };
    },
    save: async (settings) => {
      const { links, ...rest } = settings;
      const body = {
        version: 1,
        ...rest,
        links: links.map(({ accessKey, ...entry }) => ({ ...entry, accessKeyEncrypted: accessKey ? options.crypto.encrypt(accessKey) : unreadable.get(entry.name) ?? '' })),
        updatedAt: new Date().toISOString(),
      };
      await publishStoreAtomically(dataPath, JSON.stringify(body, null, 2), { writeBackup: false, ensureDirectory: true });
    },
  };
}

async function readJson(dataPath: string, warn: (event: Record<string, unknown>) => void): Promise<Record<string, unknown> | undefined> {
  let text: string;
  try {
    text = await fs.readFile(dataPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn({ code: 'PEER_SETTINGS_LOAD_FAILED', path: dataPath });
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    warn({ code: 'PEER_SETTINGS_PARSE_FAILED', path: dataPath });
    return undefined;
  }
}

/** A key changes once for each connection code, so more only pile up when the remote offers one at every connection. */
const MAX_REPLACED_KEYS = 16;

/** The settings as the UI sees them: keys replaced by hasAccessKey (FR-MCP-020 AC-2). */
export function peerSettingsView(settings: PeerLinkSettings): Record<string, unknown> {
  return {
    ...settings,
    links: settings.links.map(({ accessKey, replacedKeyHashes: _replaced, ...entry }) => ({ ...entry, hasAccessKey: accessKey !== '' })),
  };
}

export interface PeerLinkControl {
  get(): Record<string, unknown>;
  /** The current settings with their keys, for the messenger (never sent to the browser). */
  settings(): PeerLinkSettings;
  update(patch: Record<string, unknown>): Promise<Record<string, unknown>>;
  /**
   * FR-MCP-024 AC-3: saves the certificate an unpinned link met first at `url`; a pinned link, or
   * one whose address changed meanwhile (review M2), is left alone.
   */
  learnFingerprint(name: string, url: string, fingerprint: string): Promise<Record<string, unknown>>;
  /** @req SEC-MSG-003 AC-4: remembers that the links with this key proved it, so it is never sent again. */
  learnKeyProof(accessKey: string): Promise<Record<string, unknown>>;
  /**
   * @req SEC-MSG-003 AC-6: `link` uses `newKey` from now on. It is found by its key and server, as its name may have changed;
   * a link to another server that was given the same token does not get the key. ok: false when there is none.
   */
  replaceKey(link: PeerLinkEntry, newKey: string): Promise<Record<string, unknown>>;
  /** FR-MCP-024 AC-4: "trust the new certificate" -- forgets the remembered one, so the link reconnects. */
  forgetFingerprint(name: string): Promise<Record<string, unknown>>;
}

export function createPeerLinkControl(deps: {
  store: PeerLinkFileStore;
  initial: PeerLinkSettings;
  apply: (settings: PeerLinkSettings) => void;
  status: () => unknown[];
  /** FR-MCP-020 AC-6: why a new node name may not be used (the messenger's rename check), or null. */
  checkNodeName?: (name: string) => string | null;
}): PeerLinkControl {
  let current = deps.initial;
  let saving: Promise<unknown> = Promise.resolve();
  const get = () => ({
    ok: true,
    settings: peerSettingsView(current),
    peers: deps.status(),
    defaults: {
      ...peerSettingsView(DEFAULT_PEER_LINK_SETTINGS),
      timeoutRatio: PEER_TIMEOUT_RATIO,
      inboundScopeChoices: [...PEER_INBOUND_SCOPE_CHOICES],
    },
  });
  // Saves run one after another, so each works on the settings the one before it left.
  const serially = (step: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> => {
    const run = saving.then(step);
    saving = run.then(() => undefined, () => undefined);
    return run;
  };
  const commit = async (next: PeerLinkSettings) => {
    await deps.store.save(next);
    current = next;
    deps.apply(current);
    return get();
  };
  const withLink = (name: string, change: (link: PeerLinkEntry) => PeerLinkEntry): PeerLinkSettings => ({
    ...current,
    links: current.links.map((link) => (link.name === name ? change(link) : link)),
  });
  return {
    get,
    settings: () => current,
    update: (patch) => serially(async () => {
      const checked = validatePeerLinkSettings(patch, current);
      if (!checked.ok) return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: checked.fieldErrors };
      const refusal = checked.settings.nodeName === current.nodeName ? null : deps.checkNodeName?.(checked.settings.nodeName) ?? null;
      if (refusal) return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { nodeName: refusal } };
      return commit(checked.settings);
    }),
    learnFingerprint: (name, url, fingerprint) => serially(async () => {
      const link = current.links.find((entry) => entry.name === name);
      if (!link || link.url !== url || link.tlsFingerprintSha256 !== undefined) return get();
      return commit(withLink(name, (entry) => ({ ...entry, tlsFingerprintSha256: fingerprint })));
    }),
    learnKeyProof: (accessKey) => serially(async () => {
      const learns = (link: PeerLinkEntry) => link.accessKey === accessKey && !link.requiresKeyProof;
      if (!current.links.some(learns)) return get();
      return commit({ ...current, links: current.links.map((link) => (learns(link) ? { ...link, requiresKeyProof: true } : link)) });
    }),
    replaceKey: ({ accessKey, url, tlsFingerprintSha256: pin }, newKey) => serially(async () => {
      const agreed = (link: PeerLinkEntry) => link.accessKey === accessKey && link.url === url
        && (pin === undefined || link.tlsFingerprintSha256 === undefined || link.tlsFingerprintSha256 === pin);
      if (!current.links.some(agreed)) return { ok: false, code: 'PEER_LINK_NOT_FOUND' };
      const follow = (link: PeerLinkEntry): PeerLinkEntry => ({
        ...link, accessKey: newKey, requiresKeyProof: true, replacedKeyHashes: [...(link.replacedKeyHashes ?? []), replacedKeyHash(accessKey)].slice(-MAX_REPLACED_KEYS),
      });
      return commit({ ...current, links: current.links.map((link) => (agreed(link) ? follow(link) : link)) });
    }),
    forgetFingerprint: (name) => serially(async () => {
      if (!current.links.some((entry) => entry.name === name)) return { ok: false, code: 'PEER_LINK_NOT_FOUND' };
      return commit(withLink(name, ({ tlsFingerprintSha256: _forgotten, ...entry }) => entry));
    }),
  };
}
