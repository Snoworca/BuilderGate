// IR-SBOARD-001, IR-SBOARD-002: what the server keeps about a session and its project, and the calls for it.

export type ProgressState = 'in_progress' | 'blocked' | 'review' | 'done';
export type SessionMetaField = 'project' | 'duty' | 'goal' | 'progress' | 'agentNote' | 'userMemo';
/** Who set a value: the user, the session above, the session itself, or the server on its own. */
export type SessionMetaSource = 'user' | 'supervisor' | 'self' | 'system';

export interface ProgressReport {
  state: ProgressState;
  summary: string;
  reportedAt: string;
}

export interface SessionMeta {
  sessionKey: string;
  tabId: string;
  workspaceId: string | null;
  project: { id: number; name: string } | null;
  duty: string | null;
  goal: string | null;
  progress: ProgressReport | null;
  agentNote: string | null;
  userMemo: string | null;
  sources: Record<SessionMetaField, SessionMetaSource | null>;
  supervisorSessionKey: string | null;
  cwd: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  closedAt: string | null;
}

/** Only the given fields change; null clears one. A project is given by name and made when it is new. */
export interface SessionMetaChanges {
  project?: string | null;
  duty?: string | null;
  goal?: string | null;
  progress?: { state: ProgressState; summary?: string } | null;
  userMemo?: string | null;
}

type HistoryValue = string | { state: string; summary: string } | null;

export interface SessionMetaHistoryEntry {
  id: number;
  at: string;
  field: SessionMetaField | 'supervisor';
  oldValue: HistoryValue;
  newValue: HistoryValue;
  source: SessionMetaSource;
  actor: { sessionKey: string; alias: string } | null;
}

export interface SessionMetaHistoryPage {
  entries: SessionMetaHistoryEntry[];
  nextCursor: string | null;
}

export interface Project {
  id: number;
  name: string;
  nameSource: 'user' | 'system';
  rootPath: string | null;
  remoteUrl: string | null;
  openSessions: number;
  closedSessions: number;
  createdAt: string;
  updatedAt: string;
}

/** `message` is one line in the UI language; `field` the one the server refused, when it named one. */
export interface SessionMetaRefusal {
  code: string | undefined;
  message: string;
  field?: string | null;
}

/** A refusal and a lost request are answers. */
export type SessionMetaAnswer<T> = { ok: true; value: T } | { ok: false; refusal: SessionMetaRefusal };

export interface SessionMetaClient {
  /** The open sessions, or the closed ones too. */
  list(options?: { includeClosed?: boolean }): Promise<SessionMetaAnswer<SessionMeta[]>>;
  update(sessionKey: string, changes: SessionMetaChanges): Promise<SessionMetaAnswer<SessionMeta>>;
  /** Newest first. */
  history(sessionKey: string, cursor?: string): Promise<SessionMetaAnswer<SessionMetaHistoryPage>>;
  projects(): Promise<SessionMetaAnswer<Project[]>>;
  renameProject(id: number, name: string): Promise<SessionMetaAnswer<Project>>;
  mergeProject(id: number, intoProjectId: number): Promise<SessionMetaAnswer<{ project: Project; movedSessions: number }>>;
}
