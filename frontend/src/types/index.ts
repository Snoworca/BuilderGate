// ============================================================================
// Session Types
// ============================================================================

export interface Session {
  id: string;
  name: string;
  status: SessionStatus;
  createdAt: string;
  lastActiveAt: string;
  sortOrder: number;
}

export interface UpdateSessionRequest {
  name?: string;
  sortOrder?: number;
}

export type SessionStatus = 'running' | 'idle';

// Shell Types
export type ShellType = 'auto' | 'powershell' | 'wsl' | 'bash' | 'zsh' | 'sh' | 'cmd';

export interface ShellInfo {
  id: ShellType;
  label: string;
  icon: string;
}

// ============================================================================
// Auth Types (Phase 7)
// ============================================================================

export interface LoginResponse {
  success: boolean;
  token?: string;
  expiresIn?: number;
  requires2FA?: boolean;
  tempToken?: string;
  nextStage?: 'totp';
  message?: string;
}

export interface VerifyRequest {
  tempToken: string;
  otpCode: string;
  stage?: 'totp';
}

export interface VerifyResponse {
  success: boolean;
  token?: string;
  expiresIn?: number;
  tempToken?: string;
  nextStage?: 'totp';
  message?: string;
}

export interface RefreshResponse {
  success: boolean;
  token: string;
  expiresIn: number;
}

export type BootstrapAllowPolicy = 'localhost' | 'allowlist' | 'denied' | 'configured';

export interface BootstrapStatusResponse {
  setupRequired: boolean;
  requesterAllowed: boolean;
  allowPolicy: BootstrapAllowPolicy;
}

export interface BootstrapPasswordResponse {
  success: boolean;
  token: string;
  expiresIn: number;
}

export interface TOTPQRInfo {
  dataUrl: string;
  uri: string;
  registered: boolean;
}

// Note: Backend uses ErrorCode enum, but frontend uses string for flexibility
export interface ErrorResponse {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    timestamp: string;
  };
}

// ============================================================================
// Tab & File Manager Types (Phase 4)
// ============================================================================

// ActiveTab removed — useTabManager manages dynamic tab IDs

export interface DirectoryEntry {
  name: string;
  type: 'file' | 'directory';
  size: number;
  extension?: string;
  modified: string;
}

/** FR-FEX-018: one path's attributes (GET /files/stat). */
export interface PathStat {
  name: string;
  path: string;
  relativePath: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  extension?: string;
  modified: string;
  accessed: string;
  changed: string;
  created?: string;
  mode: string;
  permissions: string;
  childCount?: number;
  linkTarget?: string;
  /** Set when the path lies in another worktree of the session folder's repository. @req SEC-FOP-002 */
  worktree?: WorktreeLocation;
  /** Set when the path lies outside the session folder and every worktree; read-only. @req SEC-FOP-003 AC-2 */
  outside?: true;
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
  /** Set when the file lies in another worktree of the session folder's repository; read-only. @req SEC-FOP-002 */
  worktree?: WorktreeLocation;
  /** Set when the file lies outside the session folder and every worktree; read-only. @req SEC-FOP-003 AC-2 */
  outside?: true;
}

/** The worktree a path outside the session folder was read from (SEC-FOP-002 AC-5). */
export interface WorktreeLocation {
  root: string;
  name: string;
}

export interface AuthState {
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
  requires2FA: boolean;
  tempToken: string | null;
  nextStage: 'totp' | null;
  expiresAt: number | null;
  bootstrapStatus: BootstrapStatusResponse | null;
  bootstrapError: string | null;
}

export type {
  EditableSettingsKey,
  FieldApplyScope,
  FieldCapability,
  EditableSettingsValues,
  ResourceLimitsPatch,
  ResourceLimitsSettings,
  SettingsSnapshot,
  SettingsPatchRequest,
  SettingsApplySummary,
  SettingsSaveResponse
} from './settings';

export type {
  CommandPreset,
  CommandPresetKind,
  CommandPresetListResponse,
  CreateCommandPresetRequest,
  UpdateCommandPresetRequest
} from './commandPreset';

export type {
  TerminalShortcutAction,
  TerminalShortcutBinding,
  TerminalShortcutKeyDescriptor,
  TerminalShortcutProfile,
  TerminalShortcutProfileSelection,
  TerminalShortcutScope,
  TerminalShortcutState,
  CreateTerminalShortcutBindingRequest,
  ResetTerminalShortcutScopeRequest,
  SetTerminalShortcutProfileRequest,
  UpdateTerminalShortcutBindingRequest
} from './terminalShortcut';

export type {
  CreateRecoveryOptionRequest,
  RecoveryOption,
  RecoveryOptionIcon,
  RecoveryOptionListResponse,
  UpdateRecoveryOptionRequest
} from './recoveryOption';

export type {
  McpAgentProfile,
  McpAgentProfileInput,
  McpAgentStatus,
  McpBindingLifecycle,
  McpClientConfigMode,
  McpControlConfig,
  McpControlConfigPatch,
  McpFixedAccessKeyRotation,
  McpRecentAuditEvent,
  McpSearchResponse,
  McpSessionClaimCode,
  McpSessionListResponse,
  McpSessionRecord,
  McpWebhookCreateResponse,
  McpWebhookKey
} from './mcpControl';
