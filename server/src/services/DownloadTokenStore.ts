// FR-FEX-021 AC-3: single-use, short-lived download tokens. A browser download is a plain link,
// which carries no Authorization header, so the authenticated token route hands out a token that
// stands for one resolved file for a short time, and the download route spends it.
import crypto from 'node:crypto';

export interface FileDownloadTarget {
  kind?: 'file';
  sessionId: string;
  /** Absolute path the file API resolved and checked when the token was issued. */
  path: string;
  name: string;
}

/** FR-FEX-025 AC-3: a ZIP of the selected paths, checked again when the stream starts. */
export interface ZipDownloadTarget {
  kind: 'zip';
  sessionId: string;
  /** The paths as the client sent them; the download resolves them again. */
  paths: string[];
  name: string;
  jobId: string;
}

/** @req FR-MSG-035 AC-4: one room file, read again through the room's file index when the link is spent. */
export interface RoomFileDownloadTarget {
  kind: 'room-file';
  roomId: string;
  fileId: string;
  name: string;
  /** SEC-MSG-001 AC-5: asked for inline; honoured only for a sniffed image. */
  inline: boolean;
}

export type DownloadTarget = FileDownloadTarget | ZipDownloadTarget | RoomFileDownloadTarget;

type Entry = DownloadTarget & { expiresAt: number };

export class DownloadTokenStore {
  private readonly entries = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly capacity: number;

  constructor(options: { ttlMs?: number; now?: () => number; capacity?: number } = {}) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.now = options.now ?? Date.now;
    this.capacity = options.capacity ?? 256;
  }

  issue(target: DownloadTarget): string {
    this.sweep();
    // Bounded: the oldest outstanding token goes first.
    while (this.entries.size >= this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    this.entries.set(token, { ...target, expiresAt: this.now() + this.ttlMs } as Entry);
    return token;
  }

  /** The target, once: a used or expired token answers null. */
  consume(token: string): DownloadTarget | null {
    const entry = this.entries.get(token);
    if (entry === undefined) return null;
    this.entries.delete(token);
    if (entry.expiresAt <= this.now()) return null;
    if (entry.kind === 'room-file') {
      return { kind: 'room-file', roomId: entry.roomId, fileId: entry.fileId, name: entry.name, inline: entry.inline };
    }
    if (entry.kind === 'zip') {
      return { kind: 'zip', sessionId: entry.sessionId, paths: [...entry.paths], name: entry.name, jobId: entry.jobId };
    }
    return { sessionId: entry.sessionId, path: entry.path, name: entry.name };
  }

  /** SEC-BGSTAB-008 AC-7: a password change revokes them all. */
  clear(): void {
    this.entries.clear();
  }

  size(): number {
    this.sweep();
    return this.entries.size;
  }

  private sweep(): void {
    const now = this.now();
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(token);
    }
  }
}
