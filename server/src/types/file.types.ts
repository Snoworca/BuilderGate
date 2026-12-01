/**
 * File Manager Types
 * Phase 4: File Manager Core
 */

// ============================================================================
// Configuration
// ============================================================================

export interface FileManagerConfig {
  maxFileSize: number;
  maxDirectoryEntries: number;
  blockedExtensions: string[];
  blockedPaths: string[];
  cwdCacheTtlMs: number;
  /** Raw image read limit in bytes (IR-MDE-003). Absent means 20 MiB. */
  maxImageFileSize?: number;
  /** Upload size limit in bytes (FR-FEX-023 AC-4). Absent means 2 GiB. */
  maxUploadFileSize?: number;
  /** Extraction limits (FR-FOP-007 AC-4). Absent means 10 GiB and 100,000 entries. */
  maxExtractBytes?: number;
  maxExtractEntries?: number;
  /** SEC-FOP-003: read files outside the session folder read-only. Absent means off. */
  allowOutsideSessionFiles?: boolean;
}

// ============================================================================
// Directory & File Types
// ============================================================================

export interface DirectoryEntry {
  name: string;
  type: 'file' | 'directory';
  size: number;
  extension?: string;
  modified: string; // ISO 8601
}

/** FR-FEX-018: one path's attributes for the information modal. */
export interface PathStat {
  name: string;
  /** Absolute path on the server. */
  path: string;
  /** Relative to the session root, '.' for the root itself. */
  relativePath: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  extension?: string;
  modified: string;
  accessed: string;
  changed: string;
  /** Absent where the filesystem does not record it. */
  created?: string;
  /** Octal permission bits, e.g. '0644'. */
  mode: string;
  /** rwxr-xr-x form of `mode`. */
  permissions: string;
  /** Direct entries, for a directory. */
  childCount?: number;
  /** Where a symlink points, for a symlink. */
  linkTarget?: string;
  /** Set when the path lies in another worktree of the session folder's repository (SEC-FOP-002 AC-5). */
  worktree?: WorktreeLocation;
  /** Set when the path lies outside the session folder and every worktree (SEC-FOP-003 AC-2). */
  outside?: true;
}

/** SEC-FOP-002 AC-5: the worktree a path outside the session folder was read from. */
export interface WorktreeLocation {
  /** The worktree's real root path. */
  root: string;
  /** The root folder's name, e.g. 'd-1'. */
  name: string;
}

export interface DirectoryListing {
  cwd: string;
  path: string;
  entries: DirectoryEntry[];
  totalEntries: number;
}

export interface FileContent {
  path: string;
  content: string;
  size: number;
  encoding: 'utf-8' | 'unknown';
  extension: string;
  mimeType: string;
  /** Set when the file lies in another worktree; such a file is read-only (SEC-FOP-002 AC-5). */
  worktree?: WorktreeLocation;
  /** Set when the file lies outside the session folder and every worktree; read-only (SEC-FOP-003 AC-2). */
  outside?: true;
}

// ============================================================================
// Request Types
// ============================================================================

export interface CopyRequest {
  source: string;
  destination: string;
}

export interface MoveRequest {
  source: string;
  destination: string;
}

export interface CwdResponse {
  cwd: string;
}

export interface MkdirRequest {
  path: string;
  name: string;
}

export interface WriteRequest {
  path: string;
  content: string;
}
