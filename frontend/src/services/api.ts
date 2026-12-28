/**
 * API Service
 * Phase 7: Frontend Security - Auth API added
 */
import type { WaitingSessions } from '../components/SessionBoard/sessionBoardModel.ts';
import type { Project, SessionMeta, SessionMetaClient, SessionMetaHistoryPage } from '../components/SessionMeta/sessionMetaTypes.ts';
import type { WorkTimeline } from '../components/SessionBoard/workTimelineModel.ts';
import type { LoopInput, LoopRun, LoopSessionOption, LoopView } from '../components/Loop/loopTypes.ts';
import type { TodoItem } from '../components/Todo/todoModel.ts';
import type { RoleSnapshot } from '../components/SessionRoles/roleTypes.ts';
import { readRoleChangeAnswer, roleChangeRequest, type RoleChangeAnswer, type RoleMenuAction } from '../components/SessionRoles/roleModel.ts';
import { readSearchStatus, type MemorySearchStatus } from '../components/MemoryIndex/memorySearchModel.ts';
import { lostRequest, readMemoryAnswer, type MemoryAnswer, type MemoryItem, type MemoryPage, type MemoryViewerClient, type RoleHistoryPage } from '../components/MemoryViewer/memoryViewerModel.ts';
import type { Contact, Invite, InvitePolicy, LanStatus, MessengerSettingsPatch, MessengerSettingsView, MessengerState, Room, RoomDetail, RoomSummary, RoomVisibility, SearchResult, SendResult } from '../components/Messenger/messengerTypes.ts';
import { messengerErrorKey, messengerErrorParams } from '../components/Messenger/messengerErrors.ts';
import type { PostAttachment } from '../components/Messenger/attachmentModel.ts';
import { createRoomFileUploadPort } from '../components/Messenger/attachmentTransport.ts';
import type { PeerLinksRejection, PeerLinksResponse } from '../components/McpControlManager/peerLinksModel.ts';
import type { ExternalApiCall, ExternalApiClient, ExternalApiIssued, ExternalApiTokenList } from '../components/McpControlManager/externalApiModel.ts';
import type { UsageSendResult, UsageSettingsUpdate, UsageState } from '../components/UsageLimits/usageLimitsTypes.ts';
import type { DecisionTelegramState, DecisionTelegramUpdate, TelegramSessionChatState, TelegramSessionChatUpdate } from '../components/Settings/decisionTelegramTypes.ts';
import { loopRejectionMessage } from '../components/Loop/loopMessages.ts';
import {
  decisionDeliveryCall,
  exportFileNameOf,
  readDecisionAnswer,
  readDecisionImportAnswer,
  readDecisionDeliveryAnswer,
  readDecisionPreviewAnswer,
  readDecisionExplanationsAnswer,
  type DecisionAskBody,
  type DecisionCallResult,
  type DecisionExplanationClient,
  type DecisionClient,
  type DecisionDeliveryCall,
  type DecisionDraftBody,
  type DecisionExportBody,
  type DecisionListRow,
  type DecisionTargetCandidate,
} from '../components/decision/decisionModel.ts';
import type { DecisionListClient } from '../components/decision/decisionListModel.ts';
import { readDecisionBatchAnswer, readDecisionBatchPlanAnswer, type DecisionBatchClient } from '../components/decision/decisionBatchModel.ts';
import { readDecisionBackgroundFrameAnswer } from '../components/decision/decisionHtmlFrame.ts';

import { trackRefresh, waitForRefreshInFlight } from './refreshInFlight.ts';
import type { FileSearchPage } from '../components/fileExplorer/fileSearchController.ts';
import { tokenStorage } from './tokenStorage.ts';
import { authFetchWithRetry } from './authRetry.ts';
import { parseApiErrorPayload } from './apiError.ts';
import { t } from '../i18n/i18n.ts';
import type { EditorWaitInfo } from '../types/ws-protocol.ts';
import type { RemoteAccessNewDevice, RemoteAccessSettingsPatch, RemoteAccessStatus } from '../types/remoteAccess.ts';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/browser';
import type { PasskeyStatus, PasskeySummary } from './passkeyLogin.ts';
export { parseApiErrorPayload } from './apiError.ts';
import { createFileJobClient } from '../components/fileExplorer/fileJobClient.ts';
import { createFileTransferClient, type XhrLike } from '../components/fileExplorer/fileTransferClient.ts';
import { createHtmlViewClient } from '../components/editor/htmlViewClient.ts';
import { createGitClient } from '../components/Git/gitApi.ts';
import { createSessionSnapshotClient } from '../components/SessionSave/sessionSnapshotClient.ts';

import type {
  Session,
  UpdateSessionRequest,
  LoginResponse,
  BootstrapPasswordResponse,
  BootstrapStatusResponse,
  VerifyRequest,
  VerifyResponse,
  RefreshResponse,
  TOTPQRInfo,
  DirectoryListing,
  FileContent,
  PathStat,
  ShellInfo,
  ShellType,
  SettingsSnapshot,
  SettingsPatchRequest,
  SettingsSaveResponse,
  CommandPreset,
  CommandPresetListResponse,
  CreateCommandPresetRequest,
  UpdateCommandPresetRequest,
  CommandPresetKind,
  CreateTerminalShortcutBindingRequest,
  ResetTerminalShortcutScopeRequest,
  SetTerminalShortcutProfileRequest,
  TerminalShortcutBinding,
  TerminalShortcutState,
  UpdateTerminalShortcutBindingRequest,
  McpAgentProfile,
  McpAgentProfileInput,
  McpControlConfig,
  McpControlConfigPatch,
  McpFixedAccessKeyRotation,
  McpSearchResponse,
  McpSessionClaimCode,
  McpSessionListResponse,
  McpSessionRecord,
  McpWebhookCreateResponse,
  McpWebhookKey
} from '../types';
import type {
  GridLayout,
  MoveTabResult,
  Workspace,
  WorkspaceStateResponse,
  WorkspaceTab,
} from '../types/workspace';

const API_BASE = '/api';

// WebSocket client ID for x-client-id header (set by WebSocketContext)
let _wsClientId: string | null = null;

export function setWsClientId(id: string | null): void {
  _wsClientId = id;
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Parse error response from API
 */
async function parseError(res: Response): Promise<Error> {
  try {
    const data: unknown = await res.json();
    return new Error(parseApiErrorPayload(res.status, res.statusText, data));
  } catch {
    return new Error(t('apiError.httpFallback', { status: res.status, statusText: res.statusText }));
  }
}

/**
 * Get authorization headers with token (+ x-client-id for WS self-exclusion)
 */
function getAuthHeaders(): HeadersInit {
  const token = tokenStorage.getToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (_wsClientId) headers['x-client-id'] = _wsClientId;
  return headers;
}

/**
 * Fetch wrapper that detects 401 responses and triggers re-authentication.
 * When the server rejects a token (e.g. after restart with new JWT secret),
 * this clears the stale token and notifies AuthContext via a custom event.
 */
async function authFetch(input: RequestInfo | URL, init?: RequestInit, waitForRefresh = waitForRefreshInFlight): Promise<Response> {
  // REL-BGSTAB-037 AC-4: a token another tab just rotated is retried, not treated as a logout.
  return authFetchWithRetry({
    fetch: (request, options) => fetch(request, options),
    readToken: () => tokenStorage.getToken(),
    waitForRefresh,
    onExpired: () => {
      tokenStorage.clearToken();
      window.dispatchEvent(new Event('auth-expired'));
    },
  }, input, init);
}

// ============================================================================
// Auth API
// ============================================================================

export const authApi = {
  async getBootstrapStatus(): Promise<BootstrapStatusResponse> {
    const res = await fetch(`${API_BASE}/auth/bootstrap-status`);
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async bootstrapPassword(password: string, confirmPassword: string): Promise<BootstrapPasswordResponse> {
    const res = await fetch(`${API_BASE}/auth/bootstrap-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, confirmPassword }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async login(password: string): Promise<LoginResponse> {
    const res = await fetch(`${API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  // FR-BGSTAB-034
  async localLogin(): Promise<LoginResponse> {
    const res = await fetch(`${API_BASE}/auth/local-login`, { method: 'POST' });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async verify(tempToken: string, otpCode: string, stage?: 'email' | 'totp'): Promise<VerifyResponse> {
    const res = await fetch(`${API_BASE}/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tempToken, otpCode, ...(stage ? { stage } : {}) } as VerifyRequest)
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async refresh(): Promise<RefreshResponse> {
    const res = await fetch(`${API_BASE}/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      }
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async logout(): Promise<void> {
    await fetch(`${API_BASE}/auth/logout`, {
      method: 'POST',
      headers: getAuthHeaders()
    });
  },

  async getStatus(): Promise<{ authenticated: boolean }> {
    const res = await authFetch(`${API_BASE}/auth/status`, {
      headers: getAuthHeaders()
    });
    if (!res.ok) return { authenticated: false };
    return res.json();
  },

  async getTotpQr(): Promise<TOTPQRInfo | null> {
    const res = await authFetch(`${API_BASE}/auth/totp-qr`, {
      headers: getAuthHeaders(),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw await parseError(res);
    return res.json();
  }
};

// ============================================================================
// Passkey API (FR-PASSKEY-001)
// ============================================================================

export const passkeyApi = {
  async getStatus(): Promise<PasskeyStatus> {
    const res = await fetch(`${API_BASE}/auth/passkey/status`);
    if (!res.ok) return { supported: false, available: false };
    return res.json();
  },

  async getLoginOptions(): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
    const res = await fetch(`${API_BASE}/auth/passkey/login/options`, { method: 'POST' });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async verifyLogin(challengeId: string, response: AuthenticationResponseJSON): Promise<LoginResponse> {
    const res = await fetch(`${API_BASE}/auth/passkey/login/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId, response }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async getRegistrationOptions(): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
    const res = await authFetch(`${API_BASE}/auth/passkey/register/options`, { method: 'POST', headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async verifyRegistration(challengeId: string, response: RegistrationResponseJSON): Promise<{ passkey: PasskeySummary }> {
    const res = await authFetch(`${API_BASE}/auth/passkey/register/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ challengeId, response }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async list(): Promise<{ name: string; passkeys: PasskeySummary[]; passkeyOnly?: boolean }> {
    const res = await authFetch(`${API_BASE}/auth/passkey/credentials`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async remove(id: string): Promise<void> {
    const res = await authFetch(`${API_BASE}/auth/passkey/credentials/${encodeURIComponent(id)}`, { method: 'DELETE', headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
  },

  // FR-PASSKEY-002
  async setPasskeyOnly(passkeyOnly: boolean): Promise<{ passkeyOnly: boolean }> {
    const res = await authFetch(`${API_BASE}/auth/passkey/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ passkeyOnly }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async setName(name: string): Promise<{ name: string }> {
    const res = await authFetch(`${API_BASE}/auth/passkey/name`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
};

// ============================================================================
// Remote access (WireGuard) API — FR-WG-001 / FR-WG-002 / FR-WG-003
// ============================================================================

// @req FR-WG-001 AC-1 AC-6
// @req FR-WG-002 AC-1 AC-4 AC-5
// @req FR-WG-003 AC-3
export const remoteAccessApi = {
  async getStatus(): Promise<RemoteAccessStatus> {
    const res = await authFetch(`${API_BASE}/remote-access/status`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async updateSettings(patch: RemoteAccessSettingsPatch): Promise<RemoteAccessStatus> {
    const res = await authFetch(`${API_BASE}/remote-access/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async addDevice(name: string): Promise<RemoteAccessNewDevice> {
    const res = await authFetch(`${API_BASE}/remote-access/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  async removeDevice(id: string): Promise<void> {
    const res = await authFetch(`${API_BASE}/remote-access/devices/${encodeURIComponent(id)}`, { method: 'DELETE', headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
  },
};

// ============================================================================
// Session API (with auth headers)
// ============================================================================

export const sessionApi = {
  getAll: async (): Promise<Session[]> => {
    const res = await authFetch(`${API_BASE}/sessions`, {
      keepalive: true,
      headers: getAuthHeaders()
    });
    if (!res.ok) throw new Error(t('api.fetchSessionsFailed'));
    return res.json();
  },

  create: async (name?: string, shell?: ShellType, cwd?: string): Promise<Session> => {
    const res = await authFetch(`${API_BASE}/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify({ name, shell, cwd }),
    });
    if (!res.ok) throw new Error(t('api.createSessionFailed'));
    return res.json();
  },

  getShells: async (): Promise<ShellInfo[]> => {
    const res = await authFetch(`${API_BASE}/sessions/shells`, {
      headers: getAuthHeaders()
    });
    if (!res.ok) throw new Error(t('api.fetchShellsFailed'));
    return res.json();
  },

  get: async (id: string): Promise<Session> => {
    const res = await authFetch(`${API_BASE}/sessions/${id}`, {
      headers: getAuthHeaders()
    });
    if (!res.ok) throw new Error(t('api.getSessionFailed'));
    return res.json();
  },

  delete: async (id: string): Promise<void> => {
    const res = await authFetch(`${API_BASE}/sessions/${id}`, {
      method: 'DELETE',
      headers: getAuthHeaders()
    });
    if (!res.ok) throw new Error(t('api.deleteSessionFailed'));
  },

  // NOTE: sendInput and resize removed — now handled via WebSocket (Step 8)

  patchSession: async (id: string, updates: UpdateSessionRequest): Promise<Session> => {
    const res = await authFetch(`${API_BASE}/sessions/${id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify(updates),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  reorderSession: async (id: string, direction: 'up' | 'down'): Promise<void> => {
    const res = await authFetch(`${API_BASE}/sessions/${id}/reorder`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify({ direction }),
    });
    if (!res.ok) throw await parseError(res);
  },

  // FR-ARCH-014 AC-2: the GUI editor the session already waits on when a terminal attaches.
  getEditorWait: async (sessionId: string): Promise<EditorWaitInfo | null> => {
    const res = await authFetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/editor-wait`, {
      headers: getAuthHeaders()
    });
    if (!res.ok) throw await parseError(res);
    const body = await res.json() as { editor?: EditorWaitInfo | null };
    return body.editor ?? null;
  },

  // FR-ARCH-014 AC-4: ends the GUI editor the session waits on, named by the pid the notice showed.
  closeEditorWait: async (sessionId: string, pid: number): Promise<void> => {
    const res = await authFetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/editor-wait/close`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders()
      },
      body: JSON.stringify({ pid }),
    });
    if (!res.ok) throw await parseError(res);
  },

};

// ============================================================================
// File API (Phase 4)
// ============================================================================

// FR-AITUI-011: extra launch commands (aliases) for Claude and Codex.
export interface AgentAliasList { builtIn: string[]; aliases: string[] }
export type AgentAliasView = { claude: AgentAliasList; codex: AgentAliasList };

export const agentAliasApi = {
  get: async (): Promise<AgentAliasView> => {
    const res = await authFetch(`${API_BASE}/agent-aliases`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  update: async (update: { claude: string[]; codex: string[] }): Promise<AgentAliasView> => {
    const res = await authFetch(`${API_BASE}/agent-aliases`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(update),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
};

// FR-FEX-013: asynchronous, cancellable name search.
export const fileSearchApi = {
  start: async (sessionId: string, input: { path: string; query: string; includeIgnored: boolean }): Promise<{ searchId: string }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  poll: async (sessionId: string, searchId: string, after: number): Promise<FileSearchPage> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files/search/${encodeURIComponent(searchId)}?after=${after}`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  cancel: async (sessionId: string, searchId: string): Promise<void> => {
    await authFetch(`${API_BASE}/sessions/${sessionId}/files/search/${encodeURIComponent(searchId)}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
  },
};

export const fileApi = {
  getCwd: async (sessionId: string): Promise<{ cwd: string }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/cwd`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  listDirectory: async (sessionId: string, path?: string): Promise<DirectoryListing> => {
    const params = path ? `?path=${encodeURIComponent(path)}` : '';
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files${params}`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  // FR-FEX-018: one path's attributes for the information modal.
  statPath: async (sessionId: string, path: string): Promise<PathStat> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files/stat?path=${encodeURIComponent(path)}`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  readFile: async (sessionId: string, path: string): Promise<FileContent> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files/read?path=${encodeURIComponent(path)}`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  // @req IR-MDE-003
  // Fetched with the Authorization header and handed back as a Blob for
  // URL.createObjectURL — never put the token in an <img src> query.
  // @req FR-MDE-035 AC-3 AC-4: the bytes say nothing about where they came from, so the server marks an
  // image read from outside the session folder (SEC-FOP-003 AC-2) or from another worktree
  // (SEC-FOP-002 AC-13, the worktree's name URL-encoded) with a header.
  readImage: async (sessionId: string, path: string): Promise<{ blob: Blob; outside?: true; worktree?: string }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files/read-image?path=${encodeURIComponent(path)}`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    const blob = await res.blob();
    const worktree = res.headers.get('X-Worktree-Read');
    if (worktree !== null) return { blob, worktree: decodeURIComponent(worktree) };
    return res.headers.get('X-Outside-Session-Folder') === '1' ? { blob, outside: true } : { blob };
  },

  // FR-FEX-021: a single-use token for one file; the download itself is a plain link.
  createDownloadToken: async (sessionId: string, path: string): Promise<{ token: string; url: string; name: string; size: number }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files/download-token`, {
      method: 'POST',
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  // @req IR-MDE-001
  writeFile: async (sessionId: string, path: string, content: string): Promise<{ success: boolean }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ path, content }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  copyFile: async (sessionId: string, source: string, destination: string): Promise<{ success: boolean }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ source, destination }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  moveFile: async (sessionId: string, source: string, destination: string): Promise<{ success: boolean }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ source, destination }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  deleteFile: async (sessionId: string, path: string): Promise<{ success: boolean }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files?path=${encodeURIComponent(path)}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  // FR-FOP-008: an empty file, refused (409, error.code FILE_ALREADY_EXISTS) when the name is taken.
  createFile: async (sessionId: string, dirPath: string, name: string): Promise<{ success: boolean }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ path: dirPath, name }),
    });
    if (!res.ok) {
      const error = await parseError(res);
      if (res.status === 409) Object.assign(error, { code: 'FILE_ALREADY_EXISTS' });
      throw error;
    }
    return res.json();
  },

  createDirectory: async (sessionId: string, dirPath: string, name: string): Promise<{ success: boolean }> => {
    const res = await authFetch(`${API_BASE}/sessions/${sessionId}/files/mkdir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ path: dirPath, name }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
};

// File jobs (copy/move/delete with progress and decisions) -- FR-FEX-005
export const fileJobApi = createFileJobClient({ authFetch, getAuthHeaders, parseError, apiBase: API_BASE });
// Uploads and ZIP downloads -- FR-FEX-022..025. XMLHttpRequest for the upload's progress.
export const fileTransferApi = createFileTransferClient({
  authFetch,
  getAuthHeaders,
  parseError,
  apiBase: API_BASE,
  createXhr: () => new XMLHttpRequest() as unknown as XhrLike,
});
// FR-MSG-033 AC-4: room file uploads go through the same XHR upload primitive as the explorer.
export const roomFileUploadPort = createRoomFileUploadPort({
  apiBase: API_BASE,
  getAuthHeaders,
  createXhr: () => new XMLHttpRequest() as unknown as XhrLike,
});
// HTML view tokens and the resources a page requested -- FR-MDE-028, SEC-MDE-002.
export const htmlViewApi = createHtmlViewClient({ authFetch, getAuthHeaders, parseError, apiBase: API_BASE });

/** FR-GIT-001..008: read-only git views of a session's repository. */
export const gitApi = createGitClient({ authFetch, getAuthHeaders, apiBase: API_BASE });
// FR-AITUI-007 / FR-AITUI-008: session save and resume after restart.
export const sessionSnapshotApi = createSessionSnapshotClient({ authFetch, getAuthHeaders, parseError, apiBase: API_BASE });

// ============================================================================
// Workspace API (Step 7)
// ============================================================================

export const workspaceApi = {
  getAll: async (): Promise<WorkspaceStateResponse> => {
    const res = await authFetch(`${API_BASE}/workspaces`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    const state: unknown = await res.json();
    const limits = typeof state === 'object' && state !== null && !Array.isArray(state)
      ? (state as Record<string, unknown>).limits
      : undefined;
    const values = typeof limits === 'object' && limits !== null && !Array.isArray(limits)
      ? limits as Record<string, unknown>
      : undefined;
    // FR-BGSTAB-031: the server publishes exactly one capacity limit now -- the Workspace-count
    // and total-session caps were removed. The key set stays exact: an unknown key or a missing
    // one is rejected here (FR-BGSTAB-026 AC-6), where it is visible, instead of downstream.
    if (!values || Object.keys(values).length !== 1
      || !Object.hasOwn(values, 'maxTabsPerWorkspace')
      || typeof values.maxTabsPerWorkspace !== 'number' || !Number.isFinite(values.maxTabsPerWorkspace)
      || values.maxTabsPerWorkspace < 1 || values.maxTabsPerWorkspace > 16) {
      console.warn('[Workspace API] invalid-workspace-limits');
      throw new Error('invalid-workspace-limits');
    }
    return state as WorkspaceStateResponse;
  },

  create: async (name?: string): Promise<Workspace> => {
    const res = await authFetch(`${API_BASE}/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  update: async (
    id: string,
    updates: Partial<Pick<Workspace, 'name' | 'viewMode' | 'activeTabId'>>,
  ): Promise<Workspace> => {
    const res = await authFetch(`${API_BASE}/workspaces/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(updates),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  delete: async (id: string): Promise<void> => {
    const res = await authFetch(`${API_BASE}/workspaces/${id}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
  },

  reorderWorkspaces: async (workspaceIds: string[]): Promise<void> => {
    const res = await authFetch(`${API_BASE}/workspaces/order`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ workspaceIds }),
    });
    if (!res.ok) throw await parseError(res);
  },

  addTab: async (workspaceId: string, shell?: string, name?: string, cwd?: string): Promise<WorkspaceTab> => {
    const res = await authFetch(`${API_BASE}/workspaces/${workspaceId}/tabs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ shell, name, cwd }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  updateTab: async (
    workspaceId: string,
    tabId: string,
    updates: Partial<Pick<WorkspaceTab, 'name'>>,
  ): Promise<WorkspaceTab> => {
    const res = await authFetch(`${API_BASE}/workspaces/${workspaceId}/tabs/${tabId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(updates),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  deleteTab: async (workspaceId: string, tabId: string): Promise<void> => {
    const res = await authFetch(`${API_BASE}/workspaces/${workspaceId}/tabs/${tabId}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
  },

  reorderTabs: async (workspaceId: string, tabIds: string[]): Promise<void> => {
    const res = await authFetch(`${API_BASE}/workspaces/${workspaceId}/tab-order`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ tabIds }),
    });
    if (!res.ok) throw await parseError(res);
  },

  moveTab: async (
    sourceWorkspaceId: string,
    tabId: string,
    targetWorkspaceId: string,
  ): Promise<MoveTabResult> => {
    const res = await authFetch(`${API_BASE}/workspaces/${sourceWorkspaceId}/tabs/${tabId}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ targetWorkspaceId }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  updateGrid: async (workspaceId: string, layout: Record<string, unknown>): Promise<GridLayout> => {
    const res = await authFetch(`${API_BASE}/workspaces/${workspaceId}/grid`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(layout),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  restartTab: async (workspaceId: string, tabId: string): Promise<WorkspaceTab> => {
    const res = await authFetch(`${API_BASE}/workspaces/${workspaceId}/tabs/${tabId}/restart`, {
      method: 'POST',
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

};

async function sendSettingsPatch(patch: SettingsPatchRequest, waitForRefresh?: () => Promise<void>): Promise<SettingsSaveResponse> {
  const res = await authFetch(`${API_BASE}/settings`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...getAuthHeaders(),
    },
    body: JSON.stringify(patch),
  }, waitForRefresh);
  if (!res.ok) throw await parseError(res);
  return res.json();
}

export const settingsApi = {
  getSettings: async (): Promise<SettingsSnapshot> => {
    const res = await authFetch(`${API_BASE}/settings`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  patchSettings: async (patch: SettingsPatchRequest): Promise<SettingsSaveResponse> => {
    if (!patch.auth?.newPassword) return sendSettingsPatch(patch);
    // @req SEC-BGSTAB-008 AC-1: the server refuses the old token from this save on. Other requests wait
    // for the new one as they wait for a refresh; this one must not wait for itself.
    await waitForRefreshInFlight();
    return trackRefresh((async () => {
      const { login, ...saved } = await sendSettingsPatch(patch, async () => undefined);
      if (login) tokenStorage.setToken(login.token, login.expiresIn);
      return saved;
    })());
  },
};

export const mcpControlApi = {
  // FR-MCP-020 (#233): remote links (the MCP peer link).
  getPeers: async (): Promise<PeerLinksResponse> => {
    const res = await authFetch(`${API_BASE}/mcp-control/peers`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  putPeers: async (patch: Record<string, unknown>): Promise<PeerLinksResponse | PeerLinksRejection> => {
    const res = await authFetch(`${API_BASE}/mcp-control/peers`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(patch),
    });
    // FR-MCP-020 AC-3: a refusal carries fieldErrors, which the tab shows by field.
    if (res.status === 400) return res.json();
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  // FR-MCP-024 AC-4: forget the remembered certificate of a link so it reconnects and remembers the new one.
  trustPeerCertificate: async (name: string): Promise<PeerLinksResponse> => {
    const res = await authFetch(`${API_BASE}/mcp-control/peers/${encodeURIComponent(name)}/trust-certificate`, {
      method: 'POST',
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  getConfig: async (): Promise<McpControlConfig> => {
    const res = await authFetch(`${API_BASE}/mcp-control/config`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  patchConfig: async (patch: McpControlConfigPatch): Promise<McpControlConfig> => {
    const res = await authFetch(`${API_BASE}/mcp-control/config`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  // FR-MCP-024 AC-6: the MCP key again, to show it on request.
  revealFixedAccessKey: async (signal?: AbortSignal): Promise<McpFixedAccessKeyRotation> => {
    const res = await authFetch(`${API_BASE}/mcp-control/access-key`, {
      headers: getAuthHeaders(),
      cache: 'no-store',
      signal,
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  rotateFixedAccessKey: async (signal?: AbortSignal): Promise<McpFixedAccessKeyRotation> => {
    const res = await authFetch(`${API_BASE}/mcp-control/access-key/rotate`, {
      method: 'POST',
      headers: getAuthHeaders(),
      signal,
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  listAgents: async (): Promise<McpAgentProfile[]> => {
    const res = await authFetch(`${API_BASE}/mcp-control/agents`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    const data = await res.json() as { agents: McpAgentProfile[] };
    return data.agents;
  },

  createAgent: async (input: McpAgentProfileInput): Promise<McpAgentProfile> => {
    const res = await authFetch(`${API_BASE}/mcp-control/agents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  updateAgent: async (id: string, input: Partial<McpAgentProfileInput>): Promise<McpAgentProfile> => {
    const res = await authFetch(`${API_BASE}/mcp-control/agents/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  deleteAgent: async (id: string): Promise<void> => {
    const res = await authFetch(`${API_BASE}/mcp-control/agents/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
  },

  listWebhooks: async (): Promise<McpWebhookKey[]> => {
    const res = await authFetch(`${API_BASE}/mcp-control/webhooks`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    const data = await res.json() as { webhooks: McpWebhookKey[] };
    return data.webhooks;
  },

  createWebhook: async (input: Partial<McpWebhookKey>): Promise<McpWebhookCreateResponse> => {
    const res = await authFetch(`${API_BASE}/mcp-control/webhooks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  rotateWebhook: async (id: string): Promise<McpWebhookCreateResponse> => {
    const res = await authFetch(`${API_BASE}/mcp-control/webhooks/${encodeURIComponent(id)}/rotate`, {
      method: 'POST',
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  revokeWebhook: async (id: string): Promise<McpWebhookKey> => {
    const res = await authFetch(`${API_BASE}/mcp-control/webhooks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  listSessions: async (params: { query?: string; includeSelf?: boolean; actorSessionKey?: string } = {}): Promise<McpSessionListResponse> => {
    const search = new URLSearchParams();
    if (params.query) search.set('query', params.query);
    if (params.includeSelf !== undefined) search.set('includeSelf', String(params.includeSelf));
    if (params.actorSessionKey) search.set('actorSessionKey', params.actorSessionKey);
    const suffix = search.toString() ? `?${search.toString()}` : '';
    const res = await authFetch(`${API_BASE}/mcp-control/sessions${suffix}`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  searchTest: async (query: string): Promise<McpSearchResponse> => {
    const res = await authFetch(`${API_BASE}/mcp-control/sessions/search-test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify({ query }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  setSessionAlias: async (sessionKey: string, alias: string): Promise<McpSessionRecord> => {
    const res = await authFetch(`${API_BASE}/mcp-control/sessions/${encodeURIComponent(sessionKey)}/alias`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify({ alias }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  createSessionClaimCode: async (sessionKey: string): Promise<McpSessionClaimCode> => {
    const res = await authFetch(`${API_BASE}/mcp-control/sessions/${encodeURIComponent(sessionKey)}/claim-code`, {
      method: 'POST',
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  replyTest: async (sessionKey: string, prompt: string): Promise<{ accepted: boolean; auditId?: string; code?: string }> => {
    const res = await authFetch(`${API_BASE}/mcp-control/sessions/${encodeURIComponent(sessionKey)}/reply-test`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify({ prompt, deliveryMode: 'submit' }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  closeSession: async (
    sessionKey: string,
    confirmation: { confirmClose: boolean; expectedSessionKey: string; confirmationNonce: string },
  ): Promise<{ ok: boolean; status?: string; code?: string }> => {
    const res = await authFetch(`${API_BASE}/mcp-control/sessions/${encodeURIComponent(sessionKey)}/close`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(confirmation),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
};

/** The tokens and the call record of the external session API. */
async function externalApiRequest<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await authFetch(`${API_BASE}/mcp-control/external-api${path}`, {
    method: init.method ?? 'GET',
    headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
    cache: 'no-store',
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!res.ok) throw await parseError(res);
  return res.json() as Promise<T>;
}

// @req FR-MCP-036
export const externalApiClient: ExternalApiClient = {
  list: () => externalApiRequest<ExternalApiTokenList>('/tokens'),
  issue: (input) => externalApiRequest<ExternalApiIssued>('/tokens', { method: 'POST', body: input }),
  rotate: (id) => externalApiRequest<ExternalApiIssued>(`/tokens/${encodeURIComponent(id)}/rotate`, { method: 'POST' }),
  revoke: async (id) => { await externalApiRequest(`/tokens/${encodeURIComponent(id)}/revoke`, { method: 'POST' }); },
  calls: async () => (await externalApiRequest<{ calls: ExternalApiCall[] }>('/calls')).calls,
};

export const commandPresetApi = {
  getAll: async (): Promise<CommandPreset[]> => {
    const res = await authFetch(`${API_BASE}/command-presets`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    const data = await res.json() as CommandPresetListResponse;
    return data.presets;
  },

  create: async (input: CreateCommandPresetRequest): Promise<CommandPreset> => {
    const res = await authFetch(`${API_BASE}/command-presets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  update: async (id: string, input: UpdateCommandPresetRequest): Promise<CommandPreset> => {
    const res = await authFetch(`${API_BASE}/command-presets/${id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  delete: async (id: string): Promise<void> => {
    const res = await authFetch(`${API_BASE}/command-presets/${id}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
  },

  reorder: async (kind: CommandPresetKind, presetIds: string[]): Promise<void> => {
    const res = await authFetch(`${API_BASE}/command-presets/order`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify({ kind, presetIds }),
    });
    if (!res.ok) throw await parseError(res);
  },
};

export const terminalShortcutApi = {
  getState: async (): Promise<TerminalShortcutState> => {
    const res = await authFetch(`${API_BASE}/terminal-shortcuts`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  setProfile: async (input: SetTerminalShortcutProfileRequest): Promise<TerminalShortcutState> => {
    const res = await authFetch(`${API_BASE}/terminal-shortcuts/profile`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  createBinding: async (input: CreateTerminalShortcutBindingRequest): Promise<TerminalShortcutBinding> => {
    const res = await authFetch(`${API_BASE}/terminal-shortcuts/bindings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  updateBinding: async (
    id: string,
    input: UpdateTerminalShortcutBindingRequest,
  ): Promise<TerminalShortcutBinding> => {
    const res = await authFetch(`${API_BASE}/terminal-shortcuts/bindings/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },

  deleteBinding: async (id: string): Promise<void> => {
    const res = await authFetch(`${API_BASE}/terminal-shortcuts/bindings/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    if (!res.ok) throw await parseError(res);
  },

  reset: async (input: ResetTerminalShortcutScopeRequest): Promise<TerminalShortcutState> => {
    const res = await authFetch(`${API_BASE}/terminal-shortcuts/reset`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
};


// @req FR-SBOARD-003 AC-1 AC-5
export const sessionBoardApi = {
  /** The sessions that need the user's hand; null on a server whose session board is off (503). */
  waiting: async (): Promise<WaitingSessions | null> => {
    const res = await authFetch(`${API_BASE}/session-board/waiting`, { headers: getAuthHeaders() });
    if (res.status === 503) return null;
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  // @req FR-SBOARD-023 AC-1 AC-6
  /** The pieces of work since `from` (ISO 8601); null like waiting. */
  timeline: async (from: string): Promise<WorkTimeline | null> => {
    const res = await authFetch(`${API_BASE}/session-board/timeline?from=${encodeURIComponent(from)}`, { headers: getAuthHeaders() });
    if (res.status === 503) return null;
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
};

// FR-TODO-001/003/004: the to-do panel's list.
export const todoApi = {
  list: async (): Promise<TodoItem[]> => {
    const res = await authFetch(`${API_BASE}/todos`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return (await res.json()).todos;
  },
  add: async (input: { parentId: number | null; title: string; detail?: string }): Promise<TodoItem> => {
    const res = await authFetch(`${API_BASE}/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()).todo;
  },
  /** FR-TODO-006: under `parentId` (null: a category), before `beforeId` (null: at the end). */
  move: async (id: number, input: { parentId: number | null; beforeId: number | null }): Promise<TodoItem> => {
    const res = await authFetch(`${API_BASE}/todos/${id}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()).todo;
  },
  update: async (id: number, input: { title?: string; detail?: string; done?: boolean; inProgress?: boolean }): Promise<TodoItem> => {
    const res = await authFetch(`${API_BASE}/todos/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseError(res);
    return (await res.json()).todo;
  },
  remove: async (id: number): Promise<number[]> => {
    const res = await authFetch(`${API_BASE}/todos/${id}`, { method: 'DELETE', headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return (await res.json()).removed;
  },
};

// FR-MEM-014 / FR-MEM-025: the role registry and the menu's register and release calls.
export const roleApi = {
  /** null on a server that could not open its registry (503 MEMORY_STORE_UNAVAILABLE): nothing to draw. */
  snapshot: async (): Promise<RoleSnapshot | null> => {
    const res = await authFetch(`${API_BASE}/roles`, { headers: getAuthHeaders() });
    if (res.status === 503) return null;
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  /** A refusal (ROLE_TAKEN and the like) is an answer, not a failure; only a lost request throws. */
  change: async (action: RoleMenuAction, sessionKey: string): Promise<RoleChangeAnswer> => {
    const { method, role } = roleChangeRequest(action);
    const res = method === 'POST'
      ? await authFetch(`${API_BASE}/roles`, {
        method,
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({ sessionKey, role }),
      })
      : await authFetch(`${API_BASE}/roles/${encodeURIComponent(sessionKey)}?role=${role}`, { method, headers: getAuthHeaders() });
    const data: unknown = await res.json().catch(() => null);
    return readRoleChangeAnswer(action, res.status, data);
  },
};

// FR-DEC-003: the decision window's read, draft save and submit (IR-DEC-001). A refusal is an
// answer, not a failure; a refused change carries the current state for the window to show.
async function decisionCall(method: 'GET' | 'PUT' | 'POST', path: string, body?: DecisionDraftBody): Promise<DecisionCallResult> {
  return readDecisionResponse(await decisionFetch(method, path, body), readDecisionAnswer);
}

/** A decision route under /api/decisions, behind the JWT, with a JSON body when there is one. */
function decisionFetch(method: 'GET' | 'PUT' | 'POST', path: string, body?: DecisionDraftBody): Promise<Response> {
  return decisionRequest({ method, path: `${API_BASE}/decisions${path}`, body });
}

/** The answer of a decision route as `read` reads it; a refusal carries the server's message. */
async function readDecisionResponse<T>(res: Response, read: (status: number, data: unknown, message: string) => T): Promise<T> {
  const data: unknown = await res.json().catch(() => null);
  return read(res.status, data, res.ok ? '' : parseApiErrorPayload(res.status, res.statusText, data));
}

/** FR-DEC-012: the body of an explanation route: a question, an action on one, or how far the answers were read. */
type DecisionExplanationBody = DecisionAskBody | { action: string; sessionKey?: string } | { answeredThrough?: string; requestVersion?: number };

const decisionPath = (id: string) => `/${encodeURIComponent(id)}`;

// @req FR-DEC-007 AC-6
/** A decision request at its whole path, behind the JWT, with a JSON body when there is one. */
function decisionRequest(call: DecisionDeliveryCall | { method: 'GET' | 'PUT' | 'POST' | 'DELETE'; path: string; body?: DecisionDraftBody | DecisionExplanationBody | DecisionExportBody | { result: string } | { ids: string[] } }): Promise<Response> {
  const { body } = call;
  return authFetch(call.path, {
    method: call.method,
    headers: body === undefined ? getAuthHeaders() : { 'Content-Type': 'application/json', ...getAuthHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const textOrNullOf = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

// @req FR-DEC-003 AC-9 AC-15
/** GET /api/decisions with its query; null on a server that could not open its decision store (503). */
async function listDecisionRows(query: string): Promise<DecisionListRow[] | null> {
  const res = await authFetch(`${API_BASE}/decisions${query}`, { headers: getAuthHeaders() });
  if (res.status === 503) return null;
  if (!res.ok) throw await parseError(res);
  return (await res.json()).decisions;
}

// @req FR-DEC-012 AC-2 AC-5 AC-8 AC-9 AC-10 AC-12
/** An explanation route of one request, behind the JWT; every answer is the request's explanations, or the refusal. */
async function explanationCall(method: 'GET' | 'POST' | 'DELETE', id: string, path: string, body?: DecisionExplanationBody) {
  const res = await decisionRequest({ method, path: `${API_BASE}/decisions${decisionPath(id)}${path}`, body });
  return readDecisionResponse(res, readDecisionExplanationsAnswer);
}

const explanationApi: DecisionExplanationClient = {
  list: (id) => explanationCall('GET', id, '/explanations'),
  ask: (id, itemNo, body) => explanationCall('POST', id, `/items/${itemNo}/explanations`, body),
  withdraw: (id, questionId) => explanationCall('DELETE', id, `/explanations/${encodeURIComponent(questionId)}`),
  act: (id, questionId, action, sessionKey) => explanationCall('POST', id, `/explanations/${encodeURIComponent(questionId)}`, sessionKey === undefined ? { action } : { action, sessionKey }),
  // @req FR-DEC-026 AC-13
  markRead: (id, answeredThrough, requestVersion) => explanationCall('POST', id, '/explanations/read', answeredThrough === undefined && requestVersion === undefined
    ? undefined
    : { ...(answeredThrough === undefined ? {} : { answeredThrough }), ...(requestVersion === undefined ? {} : { requestVersion }) }),
};

export const decisionApi: DecisionClient = {
  /** null on a server that could not open its decision store (503). */
  list: () => listDecisionRows(''),
  // @req FR-DEC-026 AC-15
  get: (id, options) => decisionCall('GET', decisionPath(id) + (options?.includeVersions === true ? '?includeVersions=1' : '')),
  saveDraft: (id, body) => decisionCall('PUT', `${decisionPath(id)}/draft`, body),
  submit: (id, body) => decisionCall('POST', `${decisionPath(id)}/submit`, body),
  // @req FR-DEC-007 AC-3 AC-6
  delivery: async (id) => readDecisionResponse(await decisionFetch('GET', `${decisionPath(id)}/delivery`), readDecisionDeliveryAnswer),
  // @req FR-DEC-007 AC-4 AC-5 AC-6 AC-7
  deliveryAction: async (id, action, sessionKey) => readDecisionResponse(await decisionRequest(decisionDeliveryCall(id, action, sessionKey)), readDecisionDeliveryAnswer),
  // @req FR-DEC-007 AC-6
  cancelDelivery: async (id) => readDecisionResponse(await decisionRequest(decisionDeliveryCall(id, 'cancel-and-edit')), readDecisionAnswer),
  // @req FR-DEC-007 AC-1
  correctionPreview: async (id, body) => readDecisionResponse(await decisionFetch('POST', `${decisionPath(id)}/correction-preview`, body), readDecisionPreviewAnswer),
  // @req FR-DEC-007 AC-4 AC-7
  /** Every session the session registry knows, as the target picker offers them. */
  targets: async (): Promise<DecisionTargetCandidate[]> => {
    const res = await authFetch(`${API_BASE}/mcp-control/sessions?includeSelf=true`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    const listed = (await res.json()) as { sessions?: Array<Record<string, unknown>> };
    return (listed.sessions ?? []).filter((session) => typeof session.sessionKey === 'string').map((session) => ({
      sessionKey: String(session.sessionKey),
      alias: textOrNullOf(session.alias) ?? textOrNullOf(session.name) ?? String(session.sessionKey),
      cwd: textOrNullOf(session.cwd),
      agentKind: textOrNullOf(session.agentKind),
      workspaceId: textOrNullOf(session.workspaceId),
    }));
  },
  // @req FR-DEC-016 AC-3 AC-10
  exportHtml: async (id, body) => {
    const res = await decisionRequest({ method: 'POST', path: API_BASE + '/decisions' + decisionPath(id) + '/export', body });
    if (!res.ok) {
      const refusal = await readDecisionResponse(res, readDecisionAnswer);
      return refusal.ok ? { ok: false, code: 'HTTP_' + res.status, message: '' } : { ok: false, code: refusal.code, message: refusal.message };
    }
    return {
      ok: true,
      blob: await res.blob(),
      fileName: exportFileNameOf(res.headers.get('Content-Disposition'), id),
      diagrams: { drawn: Number(res.headers.get('X-Decision-Diagrams-Drawn') ?? 0), asSource: Number(res.headers.get('X-Decision-Diagrams-As-Source') ?? 0) },
    };
  },
  // @req FR-DEC-018 AC-2 AC-3 AC-7 AC-8
  importResult: async (id, result) => readDecisionResponse(await decisionRequest({ method: 'POST', path: API_BASE + '/decisions' + decisionPath(id) + '/import', body: { result } }), readDecisionImportAnswer),
  fillImport: async (id) => readDecisionResponse(await decisionRequest({ method: 'POST', path: API_BASE + '/decisions' + decisionPath(id) + '/import/fill' }), readDecisionAnswer),
  discardImport: async (id) => readDecisionResponse(await decisionRequest({ method: 'DELETE', path: API_BASE + '/decisions' + decisionPath(id) + '/import' }), readDecisionAnswer),
  // @req SEC-DEC-004 AC-1
  backgroundFrame: async (id) => readDecisionResponse(
    await decisionRequest({ method: 'POST', path: API_BASE + '/decisions' + decisionPath(id) + '/background-frame' }),
    (status, data, message) => readDecisionBackgroundFrameAnswer(id, status, data, message),
  ),
  explanation: explanationApi,
};

// @req FR-DEC-008 AC-1 AC-5
/** The list window's reads: requests in every state, and Close without deciding. */
export const decisionListApi: DecisionListClient = {
  listAll: () => listDecisionRows('?status=all'),
  listUnapplied: () => listDecisionRows('?status=unapplied'),
  dismiss: (id) => decisionCall('POST', `${decisionPath(id)}/dismiss`),
};

const batchPath = (path = '') => `${API_BASE}/decisions/delivery/batch${path}`;

// @req FR-DEC-019 AC-3 AC-5 AC-6
/** Send all: the plan, a batch and its progress, and the delivery calls of one failed line. */
export const decisionBatchApi: DecisionBatchClient = {
  plan: async () => readDecisionResponse(await decisionRequest({ method: 'GET', path: batchPath('/plan') }), readDecisionBatchPlanAnswer),
  start: async (ids) => readDecisionResponse(await decisionRequest({ method: 'POST', path: batchPath(), body: { ids } }), readDecisionBatchAnswer),
  get: async (batchId) => readDecisionResponse(await decisionRequest({ method: 'GET', path: batchPath('/' + encodeURIComponent(batchId)) }), readDecisionBatchAnswer),
  stop: async (batchId) => readDecisionResponse(await decisionRequest({ method: 'POST', path: batchPath('/' + encodeURIComponent(batchId) + '/stop') }), readDecisionBatchAnswer),
  retry: async (id) => {
    const answer = await decisionApi.deliveryAction(id, 'retry');
    return answer.ok ? { ok: true } : { ok: false, code: answer.code, message: answer.message };
  },
  text: async (id) => {
    const answer = await decisionApi.delivery(id);
    return answer.ok ? answer.delivery.text : null;
  },
  targets: () => decisionApi.targets(),
};

// FR-MEM-021 / FR-MEM-022: the memory search state for the header indicator and the settings card.
export const memoryApi = {
  /** null when the answer is not a search status, as on an older server without the route (404). */
  searchStatus: async (): Promise<MemorySearchStatus | null> => {
    const res = await authFetch(`${API_BASE}/memory/search-status`, { headers: getAuthHeaders() });
    if (res.status === 404) return null;
    if (!res.ok) throw await parseError(res);
    return readSearchStatus(await res.json());
  },
};

// IR-MEM-001 / FR-MEM-032: the memory window. A refusal and a lost request are answers the window shows.
async function memoryViewerCall<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, pick: (data: Record<string, unknown>) => T, body?: unknown): Promise<MemoryAnswer<T>> {
  try {
    const res = await authFetch(`${API_BASE}${path}`, {
      method,
      headers: body === undefined ? getAuthHeaders() : { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return readMemoryAnswer(res.status, await res.json().catch(() => null), pick);
  } catch {
    return { ok: false, refusal: lostRequest() };
  }
}

// @req IR-MEM-001 AC-1 AC-2 AC-3 AC-4 AC-5
// @req FR-MEM-032 AC-1
// @req FR-MEM-034 AC-5
export const memoryViewerApi: MemoryViewerClient = {
  browse: ({ scope, workspaceId, query, cursor }) => {
    const params = new URLSearchParams({ scope });
    if (workspaceId) params.set('workspaceId', workspaceId);
    if (query) params.set('q', query);
    if (cursor) params.set('cursor', cursor);
    return memoryViewerCall('GET', `/memory/items?${params}`, (data) => data as unknown as MemoryPage);
  },
  add: (input) => memoryViewerCall('POST', '/memory/items', (data) => data.memory as MemoryItem, input),
  replace: (id, input) => memoryViewerCall('PATCH', `/memory/items/${id}`, (data) => data.memory as MemoryItem, input),
  remove: (ids) => memoryViewerCall('DELETE', '/memory/items', (data) => data.removed as number[], { ids }),
  removeAll: () => memoryViewerCall('DELETE', '/memory/items', (data) => data.removedCount as number, { all: true }),
  roleHistory: (cursor) => memoryViewerCall('GET', `/roles/history${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, (data) => data as unknown as RoleHistoryPage),
};

// @req FR-SBOARD-014 AC-6
// @req FR-SBOARD-018 AC-5
export const sessionMetaApi: SessionMetaClient = {
  list: ({ includeClosed = false } = {}) => memoryViewerCall('GET', `/session-meta${includeClosed ? '?includeClosed=1' : ''}`, (data) => data.sessions as SessionMeta[]),
  update: (sessionKey, changes) => memoryViewerCall('PATCH', `/session-meta/${encodeURIComponent(sessionKey)}`, (data) => data.session as SessionMeta, changes),
  history: (sessionKey, cursor) => memoryViewerCall('GET', `/session-meta/${encodeURIComponent(sessionKey)}/history${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, (data) => data as unknown as SessionMetaHistoryPage),
  projects: () => memoryViewerCall('GET', '/projects', (data) => data.projects as Project[]),
  renameProject: (id, name) => memoryViewerCall('PATCH', `/projects/${id}`, (data) => data.project as Project, { name }),
  mergeProject: (id, intoProjectId) => memoryViewerCall('POST', `/projects/${id}/merge`, (data) => data as unknown as { project: Project; movedSessions: number }, { intoProjectId }),
};

// FR-LOOP-001 AC-5 / FR-LOOP-006: Tools › Loop.
export const loopApi = {
  list: async (): Promise<LoopView[]> => {
    const res = await authFetch(`${API_BASE}/loops`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return (await res.json()).loops;
  },
  save: async (id: string | null, input: LoopInput): Promise<LoopView> => {
    const res = await authFetch(id === null ? `${API_BASE}/loops` : `${API_BASE}/loops/${encodeURIComponent(id)}`, {
      method: id === null ? 'POST' : 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(input),
    });
    if (!res.ok) throw await parseLoopError(res);
    return (await res.json()).loop;
  },
  remove: async (id: string): Promise<void> => {
    const res = await authFetch(`${API_BASE}/loops/${encodeURIComponent(id)}`, { method: 'DELETE', headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
  },
  runNow: async (id: string): Promise<LoopRun> => {
    const res = await authFetch(`${API_BASE}/loops/${encodeURIComponent(id)}/run`, { method: 'POST', headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return (await res.json()).run;
  },
  history: async (id: string): Promise<LoopRun[]> => {
    const res = await authFetch(`${API_BASE}/loops/${encodeURIComponent(id)}/runs`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return (await res.json()).runs;
  },
  /** FR-LOOP-008 AC-7: the tabs an existing-session loop can send to. */
  sessions: async (): Promise<LoopSessionOption[]> => {
    const res = await authFetch(`${API_BASE}/loops/sessions`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return (await res.json()).sessions;
  },
};

/** FR-LOOP-001 AC-2..4: a refused loop says which rule it broke. */
async function parseLoopError(res: Response): Promise<Error> {
  const body: unknown = await res.clone().json().catch(() => null);
  const reason = (body as { error?: { details?: { reason?: unknown } } } | null)?.error?.details?.reason;
  const key = typeof reason === 'string' ? loopRejectionMessage(reason) : null;
  return key !== null ? new Error(t(key)) : parseError(res);
}

// FR-USAGE-005..007: usage limits under the workspace list.
export const usageLimitsApi = {
  get: async (): Promise<UsageState> => {
    const res = await authFetch(`${API_BASE}/usage-limits`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  refresh: async (): Promise<UsageState> => {
    const res = await authFetch(`${API_BASE}/usage-limits/refresh`, { method: 'POST', headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  saveSettings: async (update: Partial<Omit<UsageSettingsUpdate, 'alerts'>> & { alerts?: Partial<UsageSettingsUpdate['alerts']> }): Promise<UsageState> => {
    const res = await authFetch(`${API_BASE}/usage-limits/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(update),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  test: async (channel: 'googleChat' | 'telegram', values: { webhookUrl?: string; botToken?: string; chatId?: string }): Promise<UsageSendResult> => {
    const res = await authFetch(`${API_BASE}/usage-limits/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ channel, values }),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
};

// IR-DEC-009: answering decision requests in Telegram.
export const decisionTelegramApi = {
  get: async (): Promise<DecisionTelegramState> => {
    const res = await authFetch(`${API_BASE}/decision-telegram`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  saveSettings: async (update: DecisionTelegramUpdate): Promise<DecisionTelegramState> => {
    const res = await authFetch(`${API_BASE}/decision-telegram/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(update),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  test: async (values: { botToken: string; chatId: string; lang: string }): Promise<{ ok: boolean; error?: string }> => {
    const res = await authFetch(`${API_BASE}/decision-telegram/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(values),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  // @req IR-TGS-001 AC-1 AC-2
  getSessionChat: async (): Promise<TelegramSessionChatState> => {
    const res = await authFetch(`${API_BASE}/decision-telegram/session-chat`, { headers: getAuthHeaders() });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  saveSessionChat: async (update: TelegramSessionChatUpdate): Promise<TelegramSessionChatState> => {
    const res = await authFetch(`${API_BASE}/decision-telegram/session-chat`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify(update),
    });
    if (!res.ok) throw await parseError(res);
    return res.json();
  },
  // @req FR-DEC-024 AC-1
  /** The user is at this screen. Lost reports do no harm: the next one follows in half a minute. */
  reportActivity: (): void => {
    void authFetch(`${API_BASE}/decision-telegram/activity`, { method: 'POST', headers: getAuthHeaders() }).catch(() => undefined);
  },
};

// FR-MSG-013: the messenger window's REST API (docs/design/messenger.contract.md §9).

/** A refused messenger call, with the server's code and the rest of its body. */
export class MessengerError extends Error {
  readonly code: string | undefined;
  readonly body: Record<string, unknown>;

  constructor(message: string, code: string | undefined, body: Record<string, unknown>) {
    super(message);
    this.name = 'MessengerError';
    this.code = code;
    this.body = body;
  }
}

async function messengerCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await authFetch(`${API_BASE}/messenger${path}`, {
    method,
    headers: body === undefined ? getAuthHeaders() : { 'Content-Type': 'application/json', ...getAuthHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data: unknown = await res.json().catch(() => null);
  const record = data !== null && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {};
  if (res.ok && record.ok !== false) return record as T;
  const nested = record.error !== null && typeof record.error === 'object' ? record.error as Record<string, unknown> : {};
  const code = typeof record.code === 'string' ? record.code : typeof nested.code === 'string' ? nested.code : undefined;
  const refusal = { ...nested, ...record };
  // FR-MSG-013 AC-5: a known messenger code is worded from the catalog, filled from the refusal.
  const key = messengerErrorKey(code);
  const params = messengerErrorParams(refusal);
  const message = key === null
    ? parseApiErrorPayload(res.status, res.statusText, data)
    : `${t(key, params)}${params.reason ? ` (${params.reason})` : ''}`;
  throw new MessengerError(message, code, refusal);
}

const roomPath = (id: string) => `/rooms/${encodeURIComponent(id)}`;

export const messengerApi = {
  state: () => messengerCall<MessengerState>('GET', '/state'),
  rename: (name: string) => messengerCall<{ ok: true; name: string }>('PATCH', '/me', { name }),
  // FR-MSG-021: names shown on this server only; null clears.
  setRoomLabel: (id: string, name: string | null) => messengerCall<{ ok: true }>('PUT', `/labels/rooms/${encodeURIComponent(id)}`, { name }),
  setPersonLabel: (node: string, name: string | null) => messengerCall<{ ok: true }>('PUT', `/labels/people/${encodeURIComponent(node)}`, { name }),
  createRoom: (input: { name: string; sessions: Array<{ sessionKey: string; enter: boolean }>; people: string[]; message?: string; visibility?: RoomVisibility }) =>
    messengerCall<{ ok: true; room: Room }>('POST', '/rooms', input),
  room: (id: string, before?: number) =>
    messengerCall<RoomDetail & { ok: true }>('GET', `${roomPath(id)}?limit=50${before === undefined ? '' : `&before=${before}`}`),
  // @req FR-MSG-024 AC-7 FR-MSG-025 AC-8: the clientMsgId makes a retry safe.
  // @req FR-MSG-033 AC-12: the uploaded files go with the text as {id, name, width?, height?, thumb?}.
  send: (id: string, text: string, clientMsgId?: string, attachments: readonly PostAttachment[] = []) =>
    messengerCall<SendResult>('POST', `${roomPath(id)}/messages`, {
      ...(clientMsgId === undefined ? { text } : { text, clientMsgId }),
      ...(attachments.length === 0 ? {} : { attachments }),
    }),
  // @req FR-MSG-035 AC-4: a one-use 60 s link to a room file; inline only for a photo.
  fileLink: (id: string, fileId: string, inline: boolean) =>
    messengerCall<{ ok: true; url: string }>('POST', `${roomPath(id)}/files/${encodeURIComponent(fileId)}/link${inline ? '?inline=1' : ''}`),
  // @req FR-MSG-039 AC-2 AC-7: a view token for a decision file of the room; canSend is false for a file of an older build.
  decisionView: (id: string, fileId: string) =>
    messengerCall<{ ok: true; token: string; url: string; canSend: boolean }>('POST', `${roomPath(id)}/files/${encodeURIComponent(fileId)}/html-view`),
  // @req FR-MSG-039 AC-8: the server checks the result text and sends it to the room as a result file.
  decisionResult: (id: string, text: string, clientMsgId: string) =>
    messengerCall<SendResult>('POST', `${roomPath(id)}/decision-result`, { text, clientMsgId }),
  // @req FR-MSG-031 AC-8: drops an outbox row the keeping PC refused.
  discardFailed: (id: string, clientMsgId: string) =>
    messengerCall<{ ok: true }>('DELETE', `${roomPath(id)}/outbox/${encodeURIComponent(clientMsgId)}`),
  markRead: (id: string, seq?: number) => messengerCall<{ ok: true }>('POST', `${roomPath(id)}/read`, { seq }),
  invite: (id: string, input: { sessions?: Array<{ sessionKey: string; enter: boolean }>; people?: string[]; message?: string }) =>
    messengerCall<{ ok: true; status?: 'waiting-host' }>('POST', `${roomPath(id)}/invite`, input),
  inviteCode: (id: string, message?: string) => messengerCall<{ ok: true; code: string }>('POST', `${roomPath(id)}/invite-code`, { message }),
  removeMember: (id: string, memberId: string) =>
    messengerCall<{ ok: true }>('DELETE', `${roomPath(id)}/members/${encodeURIComponent(memberId)}`),
  leave: (id: string) => messengerCall<{ ok: true }>('POST', `${roomPath(id)}/leave`),
  updateSettings: (id: string, settings: { invitePolicy?: InvitePolicy; visibility?: RoomVisibility }) =>
    messengerCall<{ ok: true; room: Room }>('PATCH', `${roomPath(id)}/settings`, settings),
  updateSession: (id: string, sessionKey: string, patch: { enter?: boolean; pasteAll?: boolean }) =>
    messengerCall<{ ok: true }>('PATCH', `${roomPath(id)}/sessions/${encodeURIComponent(sessionKey)}`, patch),
  resume: (id: string) => messengerCall<{ ok: true }>('POST', `${roomPath(id)}/resume`),
  transfer: (id: string, node: string) => messengerCall<{ ok: true }>('POST', `${roomPath(id)}/transfer`, { node }),
  continueRoom: (id: string) => messengerCall<{ ok: true; room: Room }>('POST', `${roomPath(id)}/continue`),
  // FR-MSG-018 AC-1: `contacts` answers the join contacts dialog shown before the join request.
  acceptInvite: (id: string, input: { sessions: string[]; personOnly: boolean; enter?: boolean; contacts?: 'add' | 'skip' }) =>
    messengerCall<{ ok: true; room: Room }>('POST', `/invites/${encodeURIComponent(id)}/accept`, input),
  declineInvite: (id: string) => messengerCall<{ ok: true }>('POST', `/invites/${encodeURIComponent(id)}/decline`),
  approve: (id: string, approve: boolean) => messengerCall<{ ok: true }>('POST', `/approvals/${encodeURIComponent(id)}`, { approve }),
  // FR-MSG-020: the public-room directory. A join answers pending while the room's creator has to approve.
  // `hostNode` names the storage PC of the row chosen: two storage PCs may list the same room id.
  // FR-MSG-020 AC-5: hostNode names the storage PC of the row chosen; two storage PCs may list the same room id.
  joinPublic: (roomId: string, hostNode: string) =>
    messengerCall<{ ok: true; room?: RoomSummary; pending?: true }>('POST', `/directory/${encodeURIComponent(roomId)}/join`, { hostNode }),
  cancelJoinRequest: (roomId: string, hostNode: string) =>
    messengerCall<{ ok: true }>('POST', `/directory/${encodeURIComponent(roomId)}/cancel`, { hostNode }),
  markDirectorySeen: () => messengerCall<{ ok: true }>('POST', '/directory/seen'),
  dismissJoinNotice: (roomId: string) => messengerCall<{ ok: true }>('POST', `${roomPath(roomId)}/join-notice/dismiss`),
  // FR-MSG-018: the join contacts dialog after a join, Retry for one person, the room notice, and the acceptance cards.
  answerJoinContacts: (roomId: string, action: 'add' | 'skip') => messengerCall<{ ok: true }>('POST', `${roomPath(roomId)}/join-contacts`, { action }),
  retryJoinContact: (roomId: string, node: string) =>
    messengerCall<{ ok: true }>('POST', `${roomPath(roomId)}/join-contacts/${encodeURIComponent(node)}/retry`),
  dismissJoinContactsNotice: (roomId: string) => messengerCall<{ ok: true }>('POST', `${roomPath(roomId)}/join-contacts/notice/dismiss`),
  answerJoinCard: (newcomer: string, accept: boolean) =>
    messengerCall<{ ok: true }>('POST', `/join-cards/${encodeURIComponent(newcomer)}/${accept ? 'accept' : 'decline'}`),
  connectionCode: () => messengerCall<{ ok: true; code: string; expiresAt: string }>('GET', '/code'),
  redeemCode: (code: string) =>
    messengerCall<{ ok: true; kind: 'contact'; contact: Contact } | { ok: true; kind: 'invite'; invite: Invite }>('POST', '/codes/redeem', { code }),
  addContact: (name: string, address: string) => messengerCall<{ ok: true; contact: Contact }>('POST', '/contacts', { name, address }),
  removeContact: (name: string) => messengerCall<{ ok: true }>('DELETE', `/contacts/${encodeURIComponent(name)}`),
  // FR-MSG-008 AC-10: 'peer' or 'offer' when the contact was made over an existing connection; 'none' when a code or address is still needed.
  addParticipant: (node: string) =>
    messengerCall<{ ok: true; via: 'peer' | 'offer' | 'none'; state?: string }>('POST', '/contacts/participant', { node }),
  // FR-MSG-008 AC-17: a connection code for one contact, handed over by hand.
  reconnectCode: (name: string) =>
    messengerCall<{ ok: true; code: string; expiresAt: string }>('POST', `/contacts/${encodeURIComponent(name)}/code`),
  answerRequest: (id: string, accept: boolean) =>
    messengerCall<{ ok: true }>('POST', `/requests/${encodeURIComponent(id)}/${accept ? 'accept' : 'decline'}`),
  lan: () => messengerCall<{ ok: true } & LanStatus>('GET', '/lan'),
  // FR-MSG-014 AC-3/AC-4: protocol and allowList are sent only when they change.
  setLan: (body: { receiving: boolean; port?: number; protocol?: 'http' | 'https'; allowList?: string[] }) =>
    messengerCall<{ ok: true } & LanStatus>('PATCH', '/lan', body),
  // @req FR-MSG-026 AC-4 AC-5 AC-6: the one browser entry point of the messenger settings; a patch names only the keys it changes.
  settings: () => messengerCall<{ ok: true } & MessengerSettingsView>('GET', '/settings'),
  patchSettings: (patch: MessengerSettingsPatch) =>
    messengerCall<{ ok: true } & MessengerSettingsView>('PATCH', '/settings', patch),
  // @req FR-MSG-030 AC-16: try the configured folders again after the store could not be used.
  retryStorage: () => messengerCall<{ ok: true } & MessengerSettingsView>('POST', '/settings/storage/retry'),
  search: (query: string) => messengerCall<SearchResult & { ok: true }>('GET', `/search?q=${encodeURIComponent(query)}`),
};
