/**
 * BuilderGate Server - Main Entry Point
 * Phase 1: Security Infrastructure (HTTPS + Security Headers)
 * Phase 2: Authentication Core (JWT + Password)
 * Phase 3: Two-Factor Authentication
 */

import { createMcpAgentTokenStore } from './services/mcpAgentTokenStore.js';
import express from 'express';
import cors from 'cors';
import https from 'https';
import http, { type ServerResponse } from 'http';
import { existsSync, readFileSync } from 'fs';
import { mkdir, stat, writeFile } from 'fs/promises';
import crypto from 'node:crypto';
import os from 'os';
import httpProxy from 'http-proxy';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { createSessionRoutes } from './routes/sessionRoutes.js';
import { createAuthRoutes } from './routes/authRoutes.js';
import { createHealthRoutes } from './routes/healthRoutes.js';
import { createRemoteAccessRoutes } from './routes/remoteAccessRoutes.js';
import { getDefaultRemoteAccessService, httpsListenHost, readTunnelOnlySetting } from './services/RemoteAccessService.js';
import { createFileRoutes } from './routes/fileRoutes.js';
import { createGitRoutes } from './routes/gitRoutes.js';
import { GitService } from './services/git/GitService.js';
import { createRepoWatcher } from './services/git/gitRepoWatcher.js';
import { createGitRunner } from './services/git/gitRunner.js';
import { createDownloadRoutes, createDownloadTokenRoutes } from './routes/downloadRoutes.js';
import { DownloadTokenStore } from './services/DownloadTokenStore.js';
import { createUploadRoutes } from './routes/uploadRoutes.js';
import { createRequestBodyDeadline } from './middleware/requestBodyDeadline.js';
import { createZipRoutes } from './routes/zipRoutes.js';
import { createArchiveRoutes } from './routes/archiveRoutes.js';
import { createHtmlViewRoutes } from './routes/htmlViewRoutes.js';
import { HtmlViewTokenStore } from './services/HtmlViewTokenStore.js';
import { ZipArchiveService } from './services/ZipArchiveService.js';
import { UploadTempRegistry } from './services/upload/uploadTemp.js';
import { createFileJobRoutes } from './routes/fileJobRoutes.js';
import { createSettingsRoutes } from './routes/settingsRoutes.js';
import { createCommandPresetRoutes } from './routes/commandPresetRoutes.js';
import { createLoopRoutes } from './routes/loopRoutes.js';
import { createTodoRoutes } from './routes/todoRoutes.js';
import { createExternalApiRoutes, type ExternalApiRoutes } from './routes/externalApiRoutes.js';
import { createExternalApiTokenRoutes } from './routes/externalApiTokenRoutes.js';
import { createExternalApiCallRecord } from './services/externalApi/externalApiCallRecord.js';
import { openExternalApiTokenStore, type ExternalApiTokenStore } from './services/externalApi/externalApiTokenStore.js';
import { createExternalSessionApi } from './services/externalApi/externalSessionApi.js';
import { externalSessionsOf } from './services/externalApi/externalSessions.js';
import { createInputLatencyRoutes } from './routes/inputLatencyRoutes.js';
import { serverInputLatencyTelemetry } from './services/inputLatencyTelemetry.js';
import { formatTerminalObsStatus } from './services/terminalObsStatusLine.js';
import { createStaticCompression, createStaticFileHandler } from './utils/staticAssetDelivery.js';
import { TodoService } from './services/todo/TodoService.js';
import { createSharedSearchHost, decisionSearchIndexOn, startMemoryFeature, type MemoryFeature } from './services/memory/memoryFeature.js';
import { startDecisionFeature, type DecisionFeature } from './services/decision/decisionFeature.js';
import { SESSION_BOARD_OFF, type SessionBoardFeature, type SessionBoardSource } from './services/sessionBoard/sessionBoardFeature.js';
import { createSessionBoardSwitch, type SessionBoardSwitch } from './services/sessionBoard/sessionBoardSwitch.js';
import { GatewayLines } from './services/sessionBoard/reportRouting.js';
import { isAgentLookedFor, isAgentSession, isAgentStarting, isAgentUnsure, presentAgent, type AgentPresence } from './services/sessionBoard/agentPresence.js';
import { LastProcesses } from './services/sessionBoard/lastProcesses.js';
import { LOOK_LIMIT_MS, onUserEnter, SessionAgents } from './services/sessionBoard/sessionAgents.js';
import { SessionFrontReader } from './services/sessionBoard/sessionFront.js';
import { forwardTerminalIdToWsl, readWslProcesses } from './services/agentSession/wslProcesses.js';
import { createSessionBoardRoutes } from './routes/sessionBoardRoutes.js';
import { reportDelivery, reportHoldReasons, rolesOf } from './services/sessionBoard/agentDeskPorts.js';
import type { SessionDesk } from './services/sessionBoard/sessionDesk.js';
import { createLeadInputRoutes } from './routes/leadInputRoutes.js';
import { createProjectRoutes, createSessionMetaRoutes } from './routes/sessionMetaRoutes.js';
import { ScreenActivity } from './services/decision/telegram/screenActivity.js';
import { createTelegramBotApi } from './services/decision/telegram/telegramBotApi.js';
import { TelegramDecisionBridge } from './services/decision/telegram/TelegramDecisionBridge.js';
import { sessionChatTabs, TelegramSessionChat } from './services/telegramSession/TelegramSessionChat.js';
import { createTelegramSessionFiles } from './services/telegramSession/telegramSessionFiles.js';
import { createDecisionExportWriter } from './services/decision/decisionExportWriter.js';
import {
  createDecisionPaster,
  createDecisionPrepare,
  DECISION_PASTE_SOURCE,
  DecisionDeliveryQueue,
  decisionHoldReasons,
  CHOICE_SHOWN_CODE,
  decisionTerminalSignals,
  sessionKeyReadyAfter,
  type DecisionTerminalSignals,
} from './services/decision/decisionDelivery.js';
import { createDecisionFrameRoutes, createDecisionRoutes } from './routes/decisionRoutes.js';
import { DecisionFrameTokens } from './services/decision/decisionFrameTokens.js';
import { connectedScreenCount, createDecisionWebOrigin, rememberAuthenticatedOrigin } from './services/McpDecisionTools.js';
import { createRoleRoutes } from './routes/roleRoutes.js';
import { createMemoryRoutes } from './routes/memoryRoutes.js';
import { unavailableSearchStatus } from './services/memory/search/MemorySearch.js';
import { closeUnlessLead } from './services/roles/leadCloseGuard.js';
import { LoopService, type LoopRuntimePort, type LoopTabInfo } from './services/loop/LoopService.js';
import { loopDirectoryExists } from './services/loop/loopDirectory.js';
import { createUsageLimitsRoutes } from './routes/usageLimitsRoutes.js';
import { createDecisionTelegramRoutes } from './routes/decisionTelegramRoutes.js';
import { UsageLimitsService } from './services/usage/UsageLimitsService.js';
import { createUsageSources, sessionsHoldDistro } from './services/usage/usageSources.js';
import { sendGoogleChat, sendTelegram } from './services/usage/usageNotifier.js';
import { createTerminalShortcutRoutes } from './routes/terminalShortcutRoutes.js';
import { createRecoveryOptionRoutes } from './routes/recoveryOptionRoutes.js';
import { AgentAliasService } from './services/AgentAliasService.js';
import { AppError } from './utils/errors.js';
import { createSessionSnapshotRoutes } from './routes/sessionSnapshotRoutes.js';
import { SessionSnapshotService } from './services/SessionSnapshotService.js';
import { createRestoreTabOpener } from './services/sessionRestoreTabOpener.js';
import { listProcesses } from './services/agentSession/processList.js';
import { EditorWaitMonitor } from './services/editorWait/editorWait.js';
import { agentRootsForCwd } from './services/agentSession/agentRoots.js';
import { createWorkspaceRoutes } from './routes/workspaceRoutes.js';
import { createInternalShutdownRoutes } from './routes/internalShutdownRoutes.js';
import { renderMissingWebRootPage } from './utils/missingWebRootPage.js';
import { whyRequestIsRemote } from './utils/localLoginPolicy.js';
import { createTunnelEntrance, type TunnelEntrance } from './utils/tunnelEntrance.js';
import { DEFAULT_AUTH_STATE_PATH } from './services/authStateFile.js';
import { WorkspaceService } from './services/WorkspaceService.js';
import { config, getConfigPath, getServerRoot, loadConfigFromPath } from './utils/config.js';
import { SSL_DEFAULTS } from './utils/constants.js';
import { getDefaultTerminalWireFormat } from './ws/terminalWireFormatDefault.js';
import {
  describeRuntimeProvenance,
  formatForeignRootWarning,
} from './utils/runtimeProvenance.js';
import { describeGlobalPtyBackend } from './utils/ptyPlatformPolicy.js';
import { getRawConfigSnapshot, getRawConfigSnapshotCapturedAt } from './utils/rawConfigSnapshot.js';
import {
  buildTerminalPathGateKeyBackup,
  collectTerminalPathGateKeyState,
  createTerminalPathGateKeySchemaShapeId,
} from './schemas/terminalPathGateKeyBackup.js';
import { inputReliabilityMode } from './utils/inputReliabilityMode.js';
import { FileService } from './services/FileService.js';
import { FileJobManager } from './services/fileJobs/fileJobManager.js';
import { runJob } from './services/fileJobs/fileJobRunner.js';
import { nodeFileJobFsOps } from './services/fileJobs/fileJobFsOps.js';
import {
  captureSessionRoot,
  isFileJobPathBlocked,
  validateCreatePath,
  type FileJobPathPolicy,
} from './services/fileJobs/fileJobPaths.js';
import { RuntimeConfigStore } from './services/RuntimeConfigStore.js';
import { terminalResourcePolicyRuntimeAuthority } from './services/TerminalResourcePolicyRuntime.js';
import { ConfigFileRepository } from './services/ConfigFileRepository.js';
import { SettingsService, diagnosticsSettingsOf, memorySettingsOf, sessionBoardSettingsOf, sessionSaveSettingsOf, type SessionSaveSettings } from './services/SettingsService.js';
import { CommandPresetService } from './services/CommandPresetService.js';
import { TerminalShortcutService } from './services/TerminalShortcutService.js';
import { RecoveryOptionService } from './services/RecoveryOptionService.js';
import { SessionManager, sessionManager } from './services/SessionManager.js';
import {
  attachProductionTerminalAuthority,
  type ProductionTerminalAuthorityIntegration,
} from './services/TerminalAuthorityProductionAdapter.js';
import {
  createProductionTerminalAuthorityDebugRuntime,
  createTerminalAuthorityDebugHandlers,
  createTerminalAuthorityDebugService,
} from './services/TerminalAuthorityDebugService.js';
import { SSLService } from './services/SSLService.js';
import type { CryptoService } from './services/CryptoService.js';
import { createInstallationFileGuard, daemonStateFiles, type InstallationFiles } from './services/installationFiles.js';
import { openInstallationCrypto } from './services/masterKey.js';
import { protectStoredSecrets } from './services/storedSecrets.js';
import { AuthService } from './services/AuthService.js';
import { BootstrapSetupService } from './services/BootstrapSetupService.js';
import { TOTPService } from './services/TOTPService.js';
import { reconcileTotpRuntime, resolveTotpSecretFilePath } from './services/twoFactorRuntime.js';
import { performGracefulShutdown } from './services/gracefulShutdown.js';
import type { Config } from './types/config.types.js';
import type { EditableSettingsKey } from './types/settings.types.js';
import type { Workspace, WorkspaceTab } from './types/workspace.types.js';
import {
  createSecurityHeadersMiddleware,
  createNoCacheMiddleware,
  createPermissionsPolicyMiddleware,
  createAuthMiddleware,
  createJsonBodyParser,
  respondIfRequestEntityTooLarge,
  respondIfUnsupportedBodyEncoding
} from './middleware/index.js';
import { ensureDebugCaptureSessionExists, requireLocalDebugCapture } from './middleware/debugCaptureGuards.js';
import { registerTerminalAuthorityDebugRoutes } from './routes/terminalAuthorityDebugRoutes.js';
import { WsRouter } from './ws/WsRouter.js';
import { createUpgradeDispatcher } from './ws/upgradeDispatch.js';
import { isPeerDisconnectError } from './utils/fatalErrorPolicy.js';
import {
  createMcpHttpHandler,
  createMcpListenerController,
  createMcpToolService,
  issueMcpClaimCode,
} from './services/McpToolService.js';
import { createWorkspaceServiceMcpControl } from './services/McpWorkspaceControl.js';
import {
  classifyMcpBearerCredential,
  closeMcpNodeHttpListener,
  createMcpNodeHttpListener,
} from './services/McpNodeHttpListener.js';
import { acceptedThroughLanListener, createPeerLinkManager, type PeerLinkManager } from './services/peer/peerLinkManager.js';
import { createMcpFileUploads } from './services/mcpFileUpload.js';
import { createPeerLinkControl, createPeerLinkFileStore, type PeerLinkControl } from './services/peer/peerLinkStore.js';
import { normalizeFingerprint } from './services/peer/peerLinkSettings.js';
import { createMessengerKeys, guardMessengerPeerCall, type MessengerCredential } from './services/messenger/keys.js';
import { createMessengerNet, MESSENGER_CONTACT_KEY_TOOL, MESSENGER_CONTACT_REQUEST_ANSWER_TOOL, MESSENGER_CONTACT_REQUEST_TOOL, type MessengerNet, type PeerHello } from './services/messenger/contacts.js';
import { createContactRequestRawHandler, contactHttpClient } from './services/messenger/contactHttp.js';
import type { IncomingMessage } from 'node:http';
import { createFileGrants } from './services/messenger/fileGrant.js';
import { createFileHttpGet, createRoomFileRawHandler } from './services/messenger/fileHttp.js';
import { createPeerHelloAuthenticator } from './services/messenger/peerAuth.js';
import { createLanReceiver, lanAddressAllowed, lanStateView, openLanPeerListener, type LanReceiver } from './services/messenger/lanListener.js';
import { createMessengerNetRoutes } from './routes/messengerNetRoutes.js';
import { createRoomService, pasterAnswer, pasterTargetAnswer, type RoomService } from './services/messenger/roomService.js';
import { createFileRoomStore, DEFAULT_MESSENGER_DIR } from './services/messenger/roomStore.js';
import { createNodeBlobFs } from './services/messenger/blobFs.js';
import { fileServiceAgentHost, type AgentFileHost } from './services/messenger/agentFiles.js';
import { createBlobStore } from './services/messenger/blobStore.js';
import { MESSENGER_SETTINGS_DEFAULTS, messengerStorageDirs } from './services/messenger/messengerSettings.js';
import { resolveStorage } from './services/messenger/storageMove.js';
import { callRoomPeerTool, isRoomPeerTool } from './services/messenger/roomPeerTools.js';
import { createWebhookNotifier } from './services/messenger/webhookNotifier.js';
import { createMessengerRoutes } from './routes/messengerRoutes.js';
import { createMessengerFileLinkRoutes, createMessengerFileRoutes } from './routes/messengerFileRoutes.js';
import { createLabelStore, type LabelStore } from './services/messenger/labels.js';
import { buildRoomPaste, ROOM_PASTE_SOURCE } from './services/messenger/pasteFrame.js';
import { createPeerUpgradeHandler, dialPeerWebSocket, peerUpgradeAllowed } from './services/peer/peerWsTransport.js';
import { createMcpFixedAccessKeyVault, type McpFixedAccessKeyVault } from './services/McpFixedAccessKeyVault.js';
import { isAgentChoicePrompt } from './utils/agentChoicePrompt.js';
import { createMcpCallerProcessResolver, createMcpCallerSessionResolver, findClientPidFromOs } from './services/mcpCallerSession.js';
import { createSystemStatsSampler } from './services/systemStats/systemStats.js';
import { createOsSystemStatsDeps } from './services/systemStats/osSystemStats.js';
import {
  buildMcpGatewayDeliveryResponse,
} from './services/McpGatewayDeliveryResult.js';
import {
  createAgentCommandProfileService,
  createMcpAgentLifecycleService,
} from './services/AgentLifecycleService.js';
import {
  createMcpControlService,
  mergeMcpControlSecurityConfig,
} from './services/McpControlService.js';
import {
  createMcpControlConfigFileStore,
  mergeStoredMcpControlConfig,
} from './services/McpControlConfigStore.js';
import {
  applyMcpControlConfigPatch,
} from './services/McpControlConfigCoordinator.js';
import {
  buildMcpControlRouteFailure,
  isMcpControlRouteFailure,
} from './services/McpControlRouteResult.js';
import {
  createWebhookInvocationService,
  createWebhookRecordFileStore,
  sanitizeWebhookPublicRecord,
} from './services/WebhookInvocationService.js';
import {
  createSessionInputGateway,
  submitMcpDeliveryInput,
} from './services/SessionInputGateway.js';
import {
  DEFAULT_SUBMIT_ENTER_DELAY,
  isValidSubmitEnterBaseMs,
  isValidSubmitEnterPerKbMs,
  isAccepted,
  MCP_KEY_GAP_MS,
  sendKeysInOrder,
  submitWithSeparateEnter,
  type SubmitEnterDelay,
} from './services/submitDelivery.js';
import { encodeTerminalKey, type ParsedMcpKey } from './services/terminalKeys.js';
import { createHeldMessages, createMainConversationGate, createSessionLocks, createSubagentAwareDelivery, type HeldLines } from './services/mainConversationDelivery.js';
import {
  getFixedMcpAccessKeyScopes,
  validateMcpSecurityConfig,
} from './services/McpSecurityContract.js';

type McpHttpHandler = {
  handleRequest: (request: unknown) => unknown | Promise<unknown>;
};

type StringRecord = Record<string, unknown>;

type TerminalAuthorityDebugHandlerName =
  | 'handleTestIsolation'
  | 'handleRollback'
  | 'handleFault';

const app = express();
const PORT = process.env.PORT || config.server.port;
const HTTP_PORT = Number(PORT) - 1; // HTTP redirect port
// IR-DEC-002 AC-7: the address decision.request hands back points at the web server, never at the MCP listener.
const decisionWebOrigin = createDecisionWebOrigin(PORT);
const DAEMON_START_ATTEMPT_ID = process.env.BUILDERGATE_DAEMON_START_ID ?? null;
const DAEMON_STATE_GENERATION = Number.parseInt(process.env.BUILDERGATE_DAEMON_STATE_GENERATION ?? '', 10);
const TOTP_SECRET_FILE_PATH = process.env.BUILDERGATE_TOTP_SECRET_PATH;
// #80: opt-IN. The old BUILDERGATE_SUPPRESS_TOTP_QR made the safe state the one you had to
// remember to ask for, so every run that forgot it wrote a scannable second factor to stdout.
const PRINT_TOTP_QR = process.env.BUILDERGATE_PRINT_TOTP_QR === '1';
const SHUTDOWN_TOKEN = process.env.BUILDERGATE_SHUTDOWN_TOKEN;
const WEB_ROOT_ENV_KEY = 'BUILDERGATE_WEB_ROOT';
let fatalErrorLoggingInstalled = false;

// ============================================================================
// Service Instances (initialized in startServer)
// ============================================================================

let cryptoService: CryptoService;
let authService: AuthService;
let tunnelEntrance: TunnelEntrance | undefined;
let bootstrapSetupService: BootstrapSetupService;
let totpService: TOTPService | undefined;
let fileService: FileService;
let runtimeConfigStore: RuntimeConfigStore;
let settingsService: SettingsService;
let commandPresetService: CommandPresetService;
let terminalShortcutService: TerminalShortcutService;
let recoveryOptionService: RecoveryOptionService;
// FR-AITUI-011: user aliases (claudep, codexp…) for Claude and Codex.
let agentAliasService: AgentAliasService;
let workspaceService: WorkspaceService;
let sessionSnapshotService: SessionSnapshotService;
/** FR-LOOP-001..005: Tools › Loop. */
let loopService: LoopService;
/** FR-TODO-001..005: the to-do panel's list. */
let todoService: TodoService;
/** FR-USAGE-001..007: usage limits under the workspace list. */
let usageLimitsService: UsageLimitsService;
/** FR-MEM-023 (#300 review L-4): the one place the memory switch is read, the runtime settings. */
const memoryEnabledSetting = (): boolean => memorySettingsOf(runtimeConfigStore.getEditableValues()).enabled;
/** OBS-BGSTAB-012 AC-8 (#330): the [InputLatency] log switch, read where it is kept (the runtime settings). */
const inputLatencyLogSetting = (): boolean => diagnosticsSettingsOf(runtimeConfigStore.getEditableValues()).inputLatencyLog;

/** #287: long-term memory and the lead/coordinator registry (data/memory.db); off when the file cannot be opened. */
let memoryFeature: MemoryFeature | undefined;
// FR-DEC-001: undefined until started; ok:false while decisions.db cannot be opened.
let decisionFeature: DecisionFeature | undefined;
// DR-SBOARD-001, FR-SBOARD-024: ok:false while sessions.db cannot be opened or the user switched the session board off.
let sessionBoardFeature: SessionBoardFeature = SESSION_BOARD_OFF;
let sessionBoardSwitch: SessionBoardSwitch | undefined;
/** The session fields and projects; undefined while the session board is off. */
let sessionDesk: SessionDesk | undefined;
const sessionGatewayLines = new GatewayLines();
const heldSessionLines = (): HeldLines => sessionDesk?.agents.heldLines ?? sessionGatewayLines;
const openSessionDesk = () => (sessionBoardFeature.ok ? sessionBoardFeature.desk : sessionBoardFeature.code);
const openAgentDesk = () => (sessionBoardFeature.ok ? sessionBoardFeature.desk.agents : sessionBoardFeature.code);
/** SEC-MCP-005: the hashed tokens of the external session API (data/external-api-tokens.json). */
let externalApiTokens: ExternalApiTokenStore;
let externalApiRoutes: ExternalApiRoutes | undefined;
let telegramDecisionBridge: TelegramDecisionBridge;
let telegramSessionChat: TelegramSessionChat;
/** FR-TGS-002 AC-6: decision results and texts from Telegram go into a session one after another. */
const sessionTypingQueue = new DecisionDeliveryQueue();
const screenActivity = new ScreenActivity();
/** FR-AITUI-019: the auto save switch, interval and manual save retention in force. */
let sessionSaveSettings: SessionSaveSettings = sessionSaveSettingsOf(config);
let mcpListenerControllerInstance: StringRecord | null = null;
let mcpControlService: StringRecord | null = null;
// FR-MCP-016..FR-MCP-020 (#233): the MCP peer link.
let peerLinkControl: PeerLinkControl | null = null;
let peerLinkManagerRef: PeerLinkManager | null = null;
let mcpFixedAccessKeyVaultRef: McpFixedAccessKeyVault | null = null;
// FR-MSG-008/009/014: contacts, messenger keys and LAN receiving (services/messenger/contacts.ts).
let messengerNetRef: MessengerNet | null = null;
/**
 * FR-MSG-008 AC-10 (D-008): the contact peer tools -- a contact request over my own link, the receiver's decline or its key
 * request over its connection to me -- and the messenger handler each goes to; contacts.ts checks which connection each came over.
 */
const CONTACT_PEER_TOOLS: ReadonlyMap<string, (net: MessengerNet, peer: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>> = new Map([
  [MESSENGER_CONTACT_REQUEST_TOOL, (net, peer, args) => net.receiveContactRequest(peer, args)],
  [MESSENGER_CONTACT_REQUEST_ANSWER_TOOL, (net, peer, args) => net.receiveContactRequestAnswer(peer, args)],
  [MESSENGER_CONTACT_KEY_TOOL, (net, peer, args) => net.receiveContactKeyRequest(peer, args)],
]);
// FR-MSG-014: the dedicated LAN listener for peer links and contact requests (lanListener.ts).
let messengerLanRef: LanReceiver | null = null;
// FR-MSG-001..007, 009..013, 015: messenger rooms (services/messenger/roomService.ts).
let messengerRoomsRef: RoomService | null = null;
let messengerLabelsRef: LabelStore | null = null;
/** SHA-256 hex of the server certificate (main HTTPS and the direct_tls MCP listener share it). */
let serverCertificateFingerprint = '';
let webhookInvocationService: StringRecord | null = null;
let mcpControlConfigStore: StringRecord | null = null;
let mcpToolServiceForStatus: StringRecord | null = null;
let agentCommandProfileService: StringRecord | null = null;
let cwdSnapshotTimer: ReturnType<typeof setInterval> | null = null;
let terminalObservabilityTimer: ReturnType<typeof setInterval> | null = null;
let terminalAuthorityIntegration: ProductionTerminalAuthorityIntegration | null = null;

const PRODUCTION_PUBLIC_DIR = process.env[WEB_ROOT_ENV_KEY]?.trim()
  ? path.resolve(process.env[WEB_ROOT_ENV_KEY]!)
  : path.join(getServerRoot(), 'dist', 'public');
const PRODUCTION_INDEX_HTML = path.join(PRODUCTION_PUBLIC_DIR, 'index.html');

/**
 * FR-BGSTAB-030. Which checkout is this process actually serving?
 *
 * Measured 2026-09-20: started from cmd.exe, this checkout's dist inherited
 * fifteen BUILDERGATE_* variables from the Windows environment, all pointing at
 * the installed deployment. It started, /health answered 200, and the assets and
 * config were the installed deployment's. Nothing in the running system said so.
 */
/**
 * The running module's own directory — the one thing no environment variable
 * can move. `dist/index.js` sits in exactly one checkout whatever the
 * environment claims, which is what makes the question below decidable.
 *
 * The `typeof __dirname` arm is not decoration (OPS-BGSTAB-017). The packaged
 * build bundles this file to CJS, where `import.meta` does not exist; esbuild
 * substitutes an empty object, so the bare form evaluates
 * `fileURLToPath(undefined)` and throws before the server has done anything.
 * The build still succeeds, so the only symptom is an executable that will not
 * start.
 */
const RUNTIME_MODULE_DIR = typeof __dirname === 'string'
  ? __dirname
  : path.dirname(fileURLToPath(import.meta.url));

/**
 * Set only when this runtime is a packaged single executable. Inside pkg the
 * module above is loaded from a virtual `/snapshot/...` path, which is not a
 * tree anything else resolves into — so the executable's own directory is what
 * plays the anchor's role there. See OPS-BGSTAB-017.
 */
const PACKAGED_EXECUTABLE_DIR = (process as NodeJS.Process & { pkg?: unknown }).pkg
  ? path.dirname(process.execPath)
  : null;

/**
 * OPS-BGSTAB-020. The MSI installs `buildergate-install.json` beside the
 * executable, and `tools/daemon/runtime-paths.js` then keeps config and data in
 * `%LOCALAPPDATA%\BuilderGate`. Same marker, same rule, so that layout is not
 * reported as foreign.
 */
const INSTALLED_DATA_ROOT = PACKAGED_EXECUTABLE_DIR !== null
  && process.platform === 'win32'
  && existsSync(path.join(PACKAGED_EXECUTABLE_DIR, 'buildergate-install.json'))
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'BuilderGate')
  : null;

/** @req SEC-BGSTAB-007 AC-6: what the HTML view never serves. */
const INSTALLATION_FILES: InstallationFiles = {
  configPath: getConfigPath(),
  folders: [path.join(process.cwd(), 'data'), path.join(getServerRoot(), SSL_DEFAULTS.CERT_DIRECTORY)],
  files: [
    ...daemonStateFiles(process.env.BUILDERGATE_DAEMON_STATE_PATH, getServerRoot()),
    resolveTotpSecretFilePath(TOTP_SECRET_FILE_PATH),
    config.ssl?.keyPath && path.resolve(getServerRoot(), config.ssl.keyPath),
  ].filter((file): file is string => Boolean(file)),
};

const RUNTIME_PROVENANCE = describeRuntimeProvenance({
  moduleDir: RUNTIME_MODULE_DIR,
  packagedExecutableDir: PACKAGED_EXECUTABLE_DIR,
  installedDataRoot: INSTALLED_DATA_ROOT,
  serverRoot: getServerRoot(),
  configPath: getConfigPath(),
  webRoot: PRODUCTION_PUBLIC_DIR,
});

/**
 * A short digest of the served bundle entry point, so a caller can tell one
 * build from another without being handed a filesystem path. Null when there is
 * no bundle to hash, which is an honest answer rather than an invented id.
 */
function readServedBuildId(): string | null {
  try {
    return crypto.createHash('sha256')
      .update(readFileSync(PRODUCTION_INDEX_HTML))
      .digest('hex')
      .slice(0, 12);
  } catch {
    return null;
  }
}

const SERVED_BUILD_ID = readServedBuildId();

function setupFatalErrorLogging(): void {
  if (fatalErrorLoggingInstalled) {
    return;
  }

  process.on('uncaughtException', (error) => {
    // A peer closing its end of a pipe is not a reason to take down every
    // other session. A PTY teardown routinely raises EPIPE from inside the
    // child's socket pipe, and exiting there killed the whole server.
    if (isPeerDisconnectError(error)) {
      console.warn('[Runtime] Ignoring peer disconnect:', error);
      return;
    }
    console.error('[Fatal] Uncaught exception:', error);
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    console.error('[Fatal] Unhandled rejection:', reason);
  });

  fatalErrorLoggingInstalled = true;
}

function isReservedRuntimePath(pathname: string): boolean {
  return pathname === '/health' || pathname === '/ws' || pathname === '/api' || pathname.startsWith('/api/');
}

function isStaticAssetRequest(pathname: string): boolean {
  return pathname === '/assets' || pathname.startsWith('/assets/') || path.posix.extname(pathname) !== '';
}

function isHtmlNavigationRequest(req: express.Request): boolean {
  if (req.method !== 'GET') {
    return false;
  }

  const pathname = req.path;
  return !isReservedRuntimePath(pathname) && !isStaticAssetRequest(pathname);
}

function applyTwoFactorRuntime(
  nextConfig: Config,
  changedKeys: EditableSettingsKey[] = [],
  options: { initialStartup?: boolean } = {},
): string[] {
  const result = reconcileTotpRuntime({
    currentService: totpService,
    nextConfig,
    cryptoService,
    changedKeys,
    secretFilePath: TOTP_SECRET_FILE_PATH,
    printConsoleQr: PRINT_TOTP_QR,
    initialStartup: options.initialStartup ?? false,
    usedSteps: authService, // @req SEC-BGSTAB-006 AC-4
  });
  totpService = result.service;
  return result.warnings;
}

/** 종료 때 멈춘 파일 작업의 정리를 기다리는 상한. */
const FILE_JOB_SHUTDOWN_WAIT_MS = 3_000;

async function performServerGracefulShutdown(reason: string) {
  // 도는 파일 작업을 멈추고 대기·보존 타이머를 거둔다. 세션 정리보다 먼저 — 세션이 내려가는 동안
  // 작업이 그 세션으로 방송하거나 새 파일을 만들지 않게. 멈춘 러너가 쓰던 임시 파일을 지울 때까지 잠깐
  // 기다린다 — 기다리지 않으면 프로세스가 먼저 끝나 잔재가 남는다. 멈추지 않는 작업이 종료를 붙잡지 않게 상한을 둔다.
  await Promise.race([
    fileJobManager.dispose(),
    new Promise<void>((resolve) => setTimeout(resolve, FILE_JOB_SHUTDOWN_WAIT_MS).unref()),
  ]);
  // FR-TODO-001 AC-6: the to-do list is saved off the request path; write what is left.
  await Promise.race([
    todoService?.flush(),
    new Promise<void>((resolve) => setTimeout(resolve, FILE_JOB_SHUTDOWN_WAIT_MS).unref()),
  ]);
  const stopMcpListener = mcpListenerControllerInstance?.stop;
  if (typeof stopMcpListener === 'function') {
    await stopMcpListener();
  }
  // #287: no MCP call reaches the memory after the listener stops; closing checkpoints the WAL.
  if (memoryFeature?.ok) memoryFeature.close();
  // FR-SBOARD-001 AC-5: the open stretches end now; before decisions.db closes, which a look reads.
  if (sessionBoardSwitch) {
    await Promise.race([
      sessionBoardSwitch.stop(),
      new Promise<void>((resolve) => setTimeout(resolve, FILE_JOB_SHUTDOWN_WAIT_MS).unref()),
    ]);
  }
  // FR-DEC-024 AC-6: the Telegram bridge reads decisions.db, so it stops first.
  await Promise.race([
    telegramDecisionBridge?.stop(),
    new Promise<void>((resolve) => setTimeout(resolve, FILE_JOB_SHUTDOWN_WAIT_MS).unref()),
  ]);
  // FR-DEC-006 AC-7: a result being typed is recorded before decisions.db closes, so the next start does not type it again.
  if (decisionFeature?.ok) {
    await Promise.race([
      decisionFeature.close(),
      new Promise<void>((resolve) => setTimeout(resolve, FILE_JOB_SHUTDOWN_WAIT_MS).unref()),
    ]);
  }
  const result = await performGracefulShutdown(reason, {
    sessionManager,
    workspaceService,
    timers: [
      { timer: cwdSnapshotTimer },
      { timer: terminalObservabilityTimer },
    ],
  });
  cwdSnapshotTimer = null;
  terminalObservabilityTimer = null;
  return result;
}

async function callMcpControlRoute(service: StringRecord | null, method: string, payload: unknown): Promise<unknown> {
  const fn = service?.[method];
  if (typeof fn !== 'function') {
    return { ok: false, code: 'MCP_CONTROL_UNAVAILABLE', requestId: `req_${crypto.randomUUID()}` };
  }
  return await (fn as (request: unknown) => unknown)(payload);
}

function sendMcpControlRouteResult(res: express.Response, result: StringRecord, successStatus = 200): void {
  if (isMcpControlRouteFailure(result)) {
    const failure = buildMcpControlRouteFailure(result);
    res.status(failure.status).json(failure.body);
    return;
  }
  res.status(successStatus).json(result);
}

function sendMcpControlRouteError(res: express.Response, error: unknown): void {
  const message = error instanceof Error ? error.message : 'MCP_CONTROL_ERROR';
  res.status(500).json({
    ok: false,
    code: 'MCP_CONTROL_ERROR',
    message,
    requestId: `req_${crypto.randomUUID()}`,
  });
}

function flattenWebhookCredentialResult(result: StringRecord): StringRecord {
  const record = sanitizeWebhookPublicRecord(result.record);
  return {
    ...record,
    fullKey: result.fullKey,
    fullUrl: result.fullUrl,
  };
}

function parseBooleanQuery(value: unknown, defaultValue: boolean): boolean {
  if (typeof value !== 'string') {
    return defaultValue;
  }
  if (value.toLowerCase() === 'false') {
    return false;
  }
  if (value.toLowerCase() === 'true') {
    return true;
  }
  return defaultValue;
}

// FR-LOOP-003/004: what a loop run does to workspaces, tabs and the PTY. Every change broadcasts
// the event the REST workspace routes send, so open browsers follow it (FR-LOOP-004 AC-8).
function createLoopRuntime(): LoopRuntimePort {
  const broadcast = (event: string, data: object) => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll(event, data);
  return {
    workspaceExists: (id) => workspaceService.getState().workspaces.some((workspace) => workspace.id === id),
    countTabs: (id) => workspaceService.getWorkspaceTabs(id).length,
    maxTabsPerWorkspace: () => workspaceService.getLimits().maxTabsPerWorkspace,
    createWorkspace: async (name) => {
      const workspace = await workspaceService.createWorkspace(name);
      broadcast('workspace:created', workspace);
      return workspace.id;
    },
    openTab: async (workspaceId, request) => {
      const tab = await workspaceService.addTab(workspaceId, request.shell, request.name, request.cwd);
      broadcast('tab:added', tab);
      return { tabId: tab.id, sessionId: tab.sessionId };
    },
    // The tab may have been moved to another workspace since it opened, so its current one is used.
    closeTab: async (tabId) => {
      const { workspaceId } = workspaceService.getTab(tabId);
      await workspaceService.deleteTab(workspaceId, tabId);
      broadcast('tab:removed', { id: tabId, workspaceId });
    },
    tabExists: (tabId) => workspaceService.getState().tabs.some((tab) => tab.id === tabId),
    // FR-LOOP-003 AC-1: the text, then Enter on its own after the MCP wait (FR-MCP-002 AC-7/AC-8).
    submit: async (sessionId, text) => {
      const result = await submitWithSeparateEnter(
        (request) => ({ ok: sessionManager.writeInput(sessionId, String(request.data)) }),
        { data: text, delivery: { mode: 'submit', submit: true } },
        { delay: currentSubmitEnterDelay() },
      );
      if (result.ok !== false) sessionFront.typed(sessionId);
      return result.ok !== false;
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // FR-LOOP-003 AC-5: the folder rule session creation uses (a WSL /mnt/<drive> path is a Windows folder).
    directoryExists: (cwd) => loopDirectoryExists(cwd, process.platform, async (folder) => {
      const info = await stat(folder).catch(() => null);
      return info?.isDirectory() ?? false;
    }),
    // FR-LOOP-008: a tab's current session and agent, for loops that send into a tab the user opened.
    inspectTab: (tabId) => {
      const state = workspaceService.getState();
      const tab = state.tabs.find((current) => current.id === tabId);
      return tab ? loopTabInfo(tab, state.workspaces) : null;
    },
    agentForTyping: (tabId) => {
      const tab = workspaceService.getState().tabs.find((current) => current.id === tabId);
      return tab ? sessionAgents.forTyping(tab) : 'none';
    },
    takesPaste: (tabId) => {
      const tab = workspaceService.getState().tabs.find((current) => current.id === tabId);
      return tab !== undefined && sessionManager.getBracketedPasteMode(tab.currentSessionId ?? tab.sessionId);
    },
    listTabs: () => {
      const { workspaces, tabs } = workspaceService.getState();
      const order = new Map(workspaces.map((workspace) => [workspace.id, workspace.sortOrder]));
      return tabs
        .filter((tab) => order.has(tab.workspaceId))
        .sort((a, b) => (order.get(a.workspaceId)! - order.get(b.workspaceId)!) || (a.sortOrder - b.sortOrder))
        .map((tab) => loopTabInfo(tab, workspaces));
    },
  };
}

function loopTabInfo(tab: WorkspaceTab, workspaces: readonly Workspace[]): LoopTabInfo {
  const sessionId = tab.currentSessionId ?? tab.sessionId;
  const alive = tab.lifecycleState !== 'stopped' && sessionManager.hasSession(sessionId);
  return {
    tabId: tab.id,
    workspaceId: tab.workspaceId,
    workspaceName: workspaces.find((workspace) => workspace.id === tab.workspaceId)?.name ?? '',
    tabName: tab.name,
    cwd: (alive ? sessionManager.getAgentRuntimeInfo(sessionId)?.cwd : null) ?? tab.lastCwd ?? '',
    shell: tab.shellType,
    sessionId: alive ? sessionId : null,
    agent: sessionAgents.shown(tab),
  };
}

// FR-MCP-002 AC-8: read on every delivery, so a saved MCP setting applies to the next one.
function currentSubmitEnterDelay(): SubmitEnterDelay {
  const getConfig = mcpControlService?.getConfig as ((request: unknown) => unknown) | undefined;
  const config = asRecord(getConfig?.({ auth: { type: 'browser-jwt' } }));
  return {
    baseMs: isValidSubmitEnterBaseMs(config.submitEnterDelayMs) ? config.submitEnterDelayMs : DEFAULT_SUBMIT_ENTER_DELAY.baseMs,
    perKbMs: isValidSubmitEnterPerKbMs(config.submitEnterDelayPerKbMs) ? config.submitEnterDelayPerKbMs : DEFAULT_SUBMIT_ENTER_DELAY.perKbMs,
  };
}

function createMcpGatewayDelivery(): (delivery: StringRecord) => Promise<StringRecord> {
  return mcpSubagentAwareDelivery;
}

// @req FR-MCP-034 AC-1 AC-2 AC-5 AC-6: before a submitted message.send is typed, a Claude Code subagent view is
// walked back to the main conversation with Up, Down and Enter (the screen read after each key).
const mcpMainConversationGate = createMainConversationGate({
  readScreen: (sessionId) => sessionManager.readScreenBottom(sessionId),
  pressKey: (sessionId, key) => {
    const bytes = key === 'enter' ? '\r' : encodeTerminalKey(key === 'up' ? 'Up' : 'Down', { ctrl: false, alt: false, shift: false }, sessionManager.getApplicationCursorKeysMode(sessionId));
    console.info('[MCP Main Conversation]', JSON.stringify({ sessionId, key }));
    return sessionManager.writeInput(sessionId, bytes);
  },
});

function mcpCurrentSessionId(sessionKey: string): string {
  return asString(asRecord(resolveMcpGatewayTarget(sessionKey).binding).currentSessionId) ?? '';
}

// One session at a time: the gate, the delivery and the held drain of a session never interleave.
const mcpSessionExclusive = createSessionLocks();

// @req FR-MCP-034 AC-3 AC-4: messages that could not reach the main conversation, in order per session, until it shows.
const mcpHeldMessages = createHeldMessages({
  probe: async (sessionKey) => {
    const sessionId = mcpCurrentSessionId(sessionKey);
    if (sessionId === '' || !sessionManager.isSessionReady(sessionId)) return { alive: false, screen: null };
    return { alive: true, screen: await sessionManager.readScreenBottom(sessionId) };
  },
  agentIsThere: (sessionKey) => sessionAgentForTyping(sessionKey) === 'here',
  log: (line) => console.warn(line),
  exclusive: mcpSessionExclusive,
});
let mcpHeldTicker: NodeJS.Timeout | null = null;
const MCP_HELD_TICK_MS = 2000;

function startMcpHeldTicker(): void {
  if (mcpHeldTicker) return;
  mcpHeldTicker = setInterval(() => {
    void mcpHeldMessages.tick().finally(() => {
      if (mcpHeldMessages.size() === 0 && mcpHeldTicker) {
        clearInterval(mcpHeldTicker);
        mcpHeldTicker = null;
      }
    });
  }, MCP_HELD_TICK_MS);
  mcpHeldTicker.unref?.();
}

// @req FR-MCP-002 AC-11
/** Of the service that opens the agents, once it is there. */
let mcpKickoffIsOver: ((sessionKey: string, limitMs: number) => Promise<boolean>) | null = null;

const mcpSubagentAwareDelivery = createSubagentAwareDelivery({
  gate: mcpMainConversationGate,
  held: mcpHeldMessages,
  exclusive: mcpSessionExclusive,
  sessionIdOf: mcpCurrentSessionId,
  // @req FR-MCP-002 AC-11
  agentIsAway: async (sessionKey, askedAt) => {
    const tab = workspaceService.getState().tabs.find((entry) => entry.sessionKey === sessionKey);
    return tab !== undefined && sessionAgents.isAway(tab, askedAt);
  },
  // @req SEC-MCP-007 AC-2
  agentStillRuns: async (sessionKey) => {
    const tab = workspaceService.getState().tabs.find((entry) => entry.sessionKey === sessionKey);
    return tab !== undefined && sessionAgents.stillRuns(tab);
  },
  // @req FR-MCP-003 AC-6
  kickoffIsOver: async (sessionKey) => mcpKickoffIsOver?.(sessionKey, LOOK_LIMIT_MS) ?? true,
  deliverNow: (delivery) => deliverMcpGatewayNow(delivery),
  // FR-SBOARD-006 AC-8 FR-SBOARD-008 AC-6
  heldLines: {
    textNow: (sessionKey, line) => heldSessionLines().textNow(sessionKey, line),
    done: (sessionKey, line, outcome) => heldSessionLines().done(sessionKey, line, outcome),
  },
  onHeld: (sessionKey) => {
    startMcpHeldTicker();
    console.warn('[MCP Held]', JSON.stringify({ sessionKey, reason: 'TARGET_SUBAGENT_VIEW' }));
  },
});

async function deliverMcpGatewayNow(delivery: StringRecord): Promise<StringRecord> {
  const sessionKey = typeof delivery.sessionKey === 'string' ? delivery.sessionKey : '';
  const prompt = typeof delivery.prompt === 'string' ? delivery.prompt : '';
  const actor = asRecord(delivery.actor);
  const deliveryMode = delivery.deliveryMode === 'submit' ? 'submit' : 'paste';
  const targetBinding = resolveMcpGatewayTarget(sessionKey, typeof actor.sessionKey === 'string' ? actor.sessionKey : undefined);
  const gateway = createSessionInputGateway({
    writeInput: (write) => sessionManager.writeInput(
      String(write.sessionId ?? ''),
      String(write.data ?? ''),
      write.metadata as never,
      {
        inputSeqStart: typeof write.inputSeqStart === 'number' ? write.inputSeqStart : undefined,
        inputSeqEnd: typeof write.inputSeqEnd === 'number' ? write.inputSeqEnd : undefined,
      },
    ),
    auditInput: (event) => console.info('[MCP Input Audit]', JSON.stringify(event)),
    resolveTarget: () => targetBinding,
    readReplayState: () => readMcpReplayState(targetBinding),
    evaluateInputPolicy: () => ({ ok: true }),
    resolveLeader: () => targetBinding,
  });
  const gatewayRequest = {
    target: { sessionKey },
    data: prompt,
    actor,
    delivery: { mode: deliveryMode, submit: deliveryMode === 'submit' },
    replayPolicy: 'reject',
    auditContext: {
      requestId: asRecord(delivery.context).requestId,
      sourceIp: asRecord(delivery.context).sourceIp,
      promptPreviewMaxChars: 24,
    },
  };
  // FR-MCP-023: each MCP tool keeps its own gateway source (message.send, terminal.input, reply_to_leader).
  const submit = (request: StringRecord) => submitMcpDeliveryInput(gateway, request, delivery.source);
  const keys = Array.isArray(delivery.keys) ? delivery.keys as ParsedMcpKey[] : [];
  // FR-MCP-002 AC-7: a submit writes the prompt, then Enter on its own.
  let result: StringRecord = { accepted: true };
  if (prompt !== '') {
    result = await submitWithSeparateEnter(submit, gatewayRequest, { delay: currentSubmitEnterDelay() });
  }
  // FR-MCP-015 AC-1/AC-3/AC-6: then the keys, one by one, in the cursor mode the program set.
  if (keys.length > 0 && isAccepted(result)) {
    if (prompt !== '') await new Promise((resolve) => setTimeout(resolve, MCP_KEY_GAP_MS));
    const sessionId = asString(asRecord(asRecord(targetBinding).binding).currentSessionId) ?? '';
    const applicationCursor = sessionManager.getApplicationCursorKeysMode(sessionId);
    result = await sendKeysInOrder(
      submit,
      prompt !== '' ? (({ auditContext: _audit, ...rest }) => rest)(gatewayRequest) : gatewayRequest,
      keys.map((key) => ({ name: key.name, bytes: encodeTerminalKey(key.key, key.mods, applicationCursor), submits: key.submits })),
    );
  }
  if (isAccepted(result)) sessionFront.typed(asString(asRecord(asRecord(targetBinding).binding).currentSessionId) ?? '');
  return buildMcpGatewayDeliveryResponse(result);
}

// FR-MSG-004 AC-2 (contract §6), FR-DEC-006 AC-1: pastes of a trusted local caller, the messenger or decision
// delivery, each with its own gateway source — the MCP Enter policy is for agents — and multi-line text goes as a
// bracketed paste, so line breaks never act as Enter. Enter is its own write, only when the caller asks for it.
function createTrustedPaster(
  source: string,
  actorType: string,
  label: string,
  options: { preview?: boolean; /** Neither the text nor its Enter goes into a choice prompt. */ avoidChoices?: boolean } = {},
): (sessionKey: string, text: string, submit: boolean) => Promise<boolean | { ok: false; code: string }> {
  return async (sessionKey, text, submit) => {
    const targetBinding = resolveMcpGatewayTarget(sessionKey, '0');
    const targetRefusal = pasterTargetAnswer(targetBinding);
    if (targetRefusal) return targetRefusal;
    const sessionId = asString(asRecord(targetBinding.binding).currentSessionId) ?? '';
    // @req FR-DEC-006 AC-16 FR-TGS-002 AC-10: read from the screen, as the mark of the tab follows it by up to 1.5 seconds.
    const showsChoice = async (): Promise<boolean> => options.avoidChoices === true && isAgentChoicePrompt(await sessionManager.readScreenBottom(sessionId) ?? '');
    if (await showsChoice()) return { ok: false, code: CHOICE_SHOWN_CODE };
    const framed = buildRoomPaste(text, { bracketed: sessionManager.getBracketedPasteMode(sessionId), submit });
    if (!framed.ok) {
      console.warn(`[${label}] Paste refused`, JSON.stringify({ sessionKey, code: framed.code }));
      return { ok: false, code: framed.code };
    }
    const gateway = createSessionInputGateway({
      writeInput: (write) => sessionManager.writeInput(String(write.sessionId ?? ''), String(write.data ?? ''), write.metadata as never),
      auditInput: (event) => console.info(`[${label} Input Audit]`, JSON.stringify(options.preview !== false ? event : { ...event, promptPreview: undefined })),
      resolveTarget: () => targetBinding,
      readReplayState: () => readMcpReplayState(targetBinding),
      evaluateInputPolicy: () => ({ ok: true }),
    });
    const result = await submitWithSeparateEnter((request) => gateway.submitInput(request), {
      target: { sessionKey },
      data: framed.body,
      actor: { type: actorType, sessionKey: '0', scopes: ['mcp:message.paste', 'mcp:message.submit'] },
      delivery: { mode: framed.enter ? 'submit' : 'paste', submit: framed.enter },
      replayPolicy: 'reject',
      source,
    }, { delay: currentSubmitEnterDelay(), mayPressEnter: async () => !await showsChoice() });
    if (isAccepted(result)) sessionFront.typed(sessionId);
    // FR-MSG-004 AC-6/AC-8: the gateway's refusal code (e.g. INPUT_REJECTED_REPLAY_PENDING) decides retry and receipt reason.
    return pasterAnswer({ accepted: isAccepted(result), code: result.code, textWritten: result.textWritten === true });
  };
}

function createMessengerPaster(): (sessionKey: string, text: string, submit: boolean) => Promise<boolean | { ok: false; code: string }> {
  return createTrustedPaster(ROOM_PASTE_SOURCE, 'messenger', 'Messenger');
}

// @req FR-MSG-037 AC-2 FR-MSG-038 AC-4 AC-5: the folders of room agents' sessions, by the FileService rules of resolveDownload and
// its blockedPaths. A FileService refusal (AppError) becomes the answer's code.
function createMessengerAgentFiles(): AgentFileHost {
  return fileServiceAgentHost({
    sessionIdOf: (sessionKey) => workspaceService.getState().tabs.find((entry) => entry.sessionKey === sessionKey)?.sessionId,
    realCwd: (sessionId) => fileService.realCwd(sessionId),
    resolveDownload: (sessionId, filePath) => fileService.resolveDownload(sessionId, filePath),
    blockedPaths: () => fileService.blockRules.blockedPaths,
    // On Windows every shell of this family is started by wsl.exe.
    inWsl: (sessionId) => process.platform === 'win32' && ['wsl', 'bash', 'zsh', 'sh'].includes(sessionManager.getResolvedShellType(sessionId) ?? ''),
  });
}

// @req FR-TGS-002 AC-3
if (process.platform === 'win32') forwardTerminalIdToWsl(process.env);
const lastProcesses = new LastProcesses({ listProcesses });
const sessionFront = new SessionFrontReader({
  listProcesses: lastProcesses.listProcesses,
  readWslProcesses: () => readWslProcesses(),
  onLooked: () => {
    if (decisionFeature?.ok) decisionFeature.service.retryHeldDeliveries();
    void telegramSessionChat?.tick();
    messengerRoomsRef?.retryWaiting();
  },
});

const sessionAgents = new SessionAgents({ front: sessionFront, sessions: sessionManager, lastFront: lastProcesses.front });

// @req FR-MSG-004 AC-1 AC-6 FR-SBOARD-024 AC-6 FR-MCP-034 AC-4
function sessionAgentForTyping(sessionKey: string): AgentPresence {
  const tab = workspaceService.getState().tabs.find((entry) => entry.sessionKey === sessionKey);
  return tab ? sessionAgents.forTyping(tab) : 'none';
}

// FR-SBOARD-001 AC-1: what the session board judges each open tab by.
function readSessionBoardSources(): SessionBoardSource[] {
  const { tabs, workspaces } = workspaceService.getState();
  const workspaceNames = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
  return tabs.flatMap((tab) => {
    if (!tab.sessionKey) return [];
    const sessionId = tab.currentSessionId ?? tab.sessionId;
    const alive = tab.lifecycleState !== 'stopped' && sessionManager.hasSession(sessionId);
    const runtime = alive ? sessionManager.getAgentRuntimeInfo(sessionId) : null;
    return [{
      sessionKey: tab.sessionKey,
      tabId: tab.id,
      name: tab.name,
      workspaceId: tab.workspaceId,
      workspaceName: workspaceNames.get(tab.workspaceId) ?? '',
      cwd: runtime?.cwd ?? tab.lastCwd,
      agent: alive && isAgentSession(sessionAgents.signals(tab, sessionId)),
      running: sessionManager.getSession(sessionId)?.status === 'running',
      awaitingInput: tab.awaitingInput === true,
    }];
  });
}

async function readSessionBoardScreen(sessionKey: string): Promise<string | null> {
  const tab = workspaceService.getState().tabs.find((entry) => entry.sessionKey === sessionKey);
  return tab ? sessionManager.readScreenBottom(tab.currentSessionId ?? tab.sessionId) : null;
}

// FR-DEC-006 AC-3: what decision delivery holds on, read at every attempt.
/** forReport: a report waits while the agent works, so its processes need no look then. */
function readDecisionTerminal(sessionKey: string, { forReport = false }: { forReport?: boolean } = {}): DecisionTerminalSignals {
  const tab = workspaceService.getState().tabs.find((entry) => entry.sessionKey === sessionKey);
  const target = resolveMcpGatewayTarget(sessionKey, '0');
  const sessionId = target.ok === false ? null : asString(asRecord(target.binding).currentSessionId) ?? null;
  // The registered agent of a tab outlives the agent, whose shell is left, so the rule of the session board decides.
  const activity = sessionId === null ? undefined : sessionManager.getSession(sessionId)?.status;
  const bracketedPaste = sessionId !== null && sessionManager.getBracketedPasteMode(sessionId);
  // Held anyway, it needs no new look at the processes, which is slow on Windows. A working agent holds no text of the
  // user, so what is in front is looked at then too: a shell would run the text.
  const typing = bracketedPaste && !(forReport && activity === 'running') && tab?.awaitingInput !== true;
  const seen = tab && sessionId !== null ? sessionAgents.signals(tab, sessionId, typing) : null;
  return decisionTerminalSignals({
    tabOpen: tab !== undefined,
    sessionId,
    agent: seen && presentAgent(seen, activity),
    agentStarting: seen !== null && isAgentStarting(seen),
    agentLookedFor: seen !== null && isAgentLookedFor(seen),
    agentUnsure: seen !== null && isAgentUnsure(seen),
    bracketedPaste,
    awaitingInput: tab?.awaitingInput === true,
    replay: sessionId === null ? { replayPending: false, screenRepairPending: false } : readMcpReplayState(target),
    sessionStatus: activity,
  });
}

function createMcpAgentInputGateway(): { submitInput: (request: unknown) => Promise<StringRecord> } {
  return {
    submitInput: async (request: unknown) => {
      const input = asRecord(request);
      const actor = asRecord(input.actor);
      const target = asRecord(input.target);
      const sessionKey = typeof target.sessionKey === 'string' ? target.sessionKey : '';
      const targetBinding = resolveMcpGatewayTarget(sessionKey, typeof actor.sessionKey === 'string' ? actor.sessionKey : undefined);
      const gateway = createSessionInputGateway({
        writeInput: (write) => sessionManager.writeInput(
          String(write.sessionId ?? ''),
          String(write.data ?? ''),
          write.metadata as never,
          {
            inputSeqStart: typeof write.inputSeqStart === 'number' ? write.inputSeqStart : undefined,
            inputSeqEnd: typeof write.inputSeqEnd === 'number' ? write.inputSeqEnd : undefined,
          },
        ),
        auditInput: (event) => console.info('[MCP Agent Input Audit]', JSON.stringify(event)),
        resolveTarget: () => targetBinding,
        readReplayState: () => readMcpReplayState(targetBinding),
        evaluateInputPolicy: () => ({ ok: true }),
      });
      // FR-MCP-002 AC-7: open_agent command and kickoff are submits; Enter goes on its own.
      return submitWithSeparateEnter((request) => gateway.submitInput(request), input, { delay: currentSubmitEnterDelay() });
    },
  };
}

function readMcpReplayState(targetBinding: StringRecord): { replayPending: boolean; screenRepairPending: boolean } {
  const binding = asRecord(targetBinding.binding);
  const currentSessionId = typeof binding.currentSessionId === 'string' ? binding.currentSessionId : '';
  const wsRouter = app.get('wsRouter') as WsRouter | undefined;
  if (!currentSessionId || !wsRouter) {
    return { replayPending: false, screenRepairPending: false };
  }
  return wsRouter.readInputReplayState(currentSessionId);
}

function resolveMcpGatewayTarget(targetSessionKey: string, actorSessionKey?: string): StringRecord {
  const binding = workspaceService
    .listMcpSessions(actorSessionKey, true)
    .find((session) => session.sessionKey === targetSessionKey);
  if (!binding) {
    return {
      ok: false,
      code: 'TARGET_NOT_FOUND',
      message: 'MCP target session was not found',
      details: { sessionKey: targetSessionKey },
      fieldErrors: { sessionKey: 'not found' },
    };
  }
  const currentSessionId = typeof binding.currentSessionId === 'string'
    ? binding.currentSessionId
    : typeof binding.sessionId === 'string' ? binding.sessionId : '';
  if (!currentSessionId || binding.bindingLifecycle !== 'live' || !sessionManager.hasSession(currentSessionId)) {
    return {
      ok: false,
      code: 'TARGET_NOT_LIVE',
      message: 'MCP target session is not live',
      details: {
        sessionKey: targetSessionKey,
        currentSessionId,
        bindingLifecycle: binding.bindingLifecycle ?? 'unknown',
      },
      fieldErrors: { sessionKey: 'not live' },
    };
  }
  return {
    ok: true,
    binding: {
      sessionKey: targetSessionKey,
      currentSessionId,
      generation: binding.generation ?? 1,
      lifecycle: 'live',
    },
  };
}

function asRecord(value: unknown): StringRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as StringRecord : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(item => item.trim() !== '') : [];
}

// ============================================================================
// Security Middleware Stack (Phase 1)
// ============================================================================

// FR-FEX-023: the body deadline the HTTPS server's requestTimeout used to give, before anything
// reads a body (see httpsServer.requestTimeout below). The upload PUT gets an idle timeout instead.
app.use(createRequestBodyDeadline());

// Security headers (helmet)
// In development, relax CSP to allow Vite's inline scripts and HMR WebSocket
const isDev = process.env.NODE_ENV !== 'production';
app.use(createSecurityHeadersMiddleware({
  enableHSTS: true,
  ...(isDev && {
    cspDirectives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      connectSrc: ["'self'", "wss:", "ws:"],
      workerSrc: ["'self'", "blob:"],
      imgSrc: ["'self'", "data:", "blob:"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'none'"],
      // SEC-MDE-002 AC-3: the HTML viewer's iframe (see securityHeaders.ts).
      frameSrc: ["'self'"],
      frameAncestors: ["'none'"],
      formAction: ["'self'"],
      baseUri: ["'self'"],
    }
  })
}));

// Permissions-Policy header
app.use(createPermissionsPolicyMiddleware());

// No-cache for sensitive endpoints (applied selectively later)
const noCacheMiddleware = createNoCacheMiddleware();

// ============================================================================
// CORS Configuration
// ============================================================================

app.use(cors((req, callback) => {
  try {
    const runtimeCors = runtimeConfigStore?.getEditableValues().security.cors ?? {
      allowedOrigins: config.security?.cors.allowedOrigins ?? [],
      credentials: config.security?.cors.credentials ?? true,
      maxAge: config.security?.cors.maxAge ?? 86400,
    };

    const requestOrigin = req.header('Origin');
    const allowAllOrigins = runtimeCors.allowedOrigins.length === 0 && process.env.NODE_ENV !== 'production';
    const origin = !requestOrigin
      ? true
      : allowAllOrigins
        ? true
        : runtimeCors.allowedOrigins.includes(requestOrigin)
          ? requestOrigin
          : false;

    callback(null, {
      origin,
      credentials: runtimeCors.credentials,
      maxAge: runtimeCors.maxAge,
    });
  } catch (error) {
    callback(error as Error, {
      origin: false,
      credentials: false,
    });
  }
}));

app.all('/mcp', noCacheMiddleware, (_req, res) => {
  res.status(404).json({ error: { code: 'MCP_LISTENER_ONLY' } });
});

// ============================================================================
// Body Parser & General Middleware
// ============================================================================

// FR-FEX-023 AC-6: the temp files of the uploads in flight, relative to the server's working
// directory like the other data files; startServer deletes what a crash left behind.
const uploadTempRegistry = new UploadTempRegistry(path.resolve('./data/upload-temp.json'));

const fileManagerConfig = config.fileManager || {
  maxFileSize: 1048576,
  maxDirectoryEntries: 10000,
  blockedExtensions: ['.exe', '.dll', '.so', '.bin'],
  blockedPaths: ['.ssh', '.gnupg', '.aws'],
  cwdCacheTtlMs: 1000,
  maxImageFileSize: 20971520,
  maxUploadFileSize: 2147483648,
  maxExtractBytes: 10737418240,
  maxExtractEntries: 100000,
};

// 파일 조작 작업의 경로 정책은 이 객체 하나다. 라우터(요청 시점 검증)와 관리자(러너가 만드는 경로
// 검증)가 같은 것을 봐야 한쪽만 고쳐지는 일이 없다. 세션 cwd 는 파일 API 와 같은 FileService 가 푼다
// (없는 세션은 AppError(SESSION_NOT_FOUND) 로 reject).
// @req SEC-FOP-001
const fileJobPathPolicy: FileJobPathPolicy = {
  getCwd: (sessionId) => fileService.getCwd(sessionId),
  // 아래 접근자로 바로 교체된다. 교체가 빠져도 빈 목록이 아니라 기동 시 설정으로 막히게 둔다.
  blockedPaths: fileManagerConfig.blockedPaths,
};
// 설정 화면의 blockedPaths 변경은 재시작 없이 적용된다(applyScope: immediate). 기동 시 배열을 쥐고 있으면
// 새로 막은 경로로 파일 작업이 계속 들어가므로, 읽을 때마다 현재 런타임 설정을 본다. SettingsService 는
// runtimeConfigStore 를 먼저 바꾸고 실패하면 되돌리므로 FileService 와 같은 값을 가리킨다.
Object.defineProperty(fileJobPathPolicy, 'blockedPaths', {
  enumerable: true,
  get: (): readonly string[] =>
    runtimeConfigStore?.getEditableValues().fileManager.blockedPaths ?? fileManagerConfig.blockedPaths,
});

// 작업 수명은 WebSocket 연결이 아니라 세션에 매인다 — 진행·질문은 세션 방송으로 나가고, 세션이
// 지워질 때 onSessionDeleted 가 그 세션의 작업을 거둔다.
// @req FR-FOP-003
const fileJobManager = new FileJobManager({
  broadcast: (sessionId, event, payload) => sessionManager.broadcastWs(sessionId, event, payload),
  runJob,
  fsOps: nodeFileJobFsOps,
  clock: { now: () => Date.now() },
  // 대기·보존 타이머가 종료 신호 뒤 프로세스를 붙잡지 않게 unref 한다. 정상 종료는 dispose() 가 거둔다.
  timers: {
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  },
  // 검증된 경로 값은 쓰지 않는다 — 관리자 계약은 거부(reject)만 본다. 세션 루트는 작업을 받을 때(관리자가
  // 이것을 부를 때) 한 번 고정한다 — 큰 복사 도중 사용자가 터미널에서 cd 하면 매번 읽는 cwd 로는 멀쩡한
  // 목적지가 세션 밖이 되어 작업이 끝난다. blockedPaths 는 고정하지 않는다(validateCreatePath 가 매번 읽는다).
  validatePathFor: (sessionId) => {
    const root = captureSessionRoot(fileJobPathPolicy, sessionId);
    return async (p) => {
      await validateCreatePath(fileJobPathPolicy, sessionId, p, { root });
    };
  },
  // 디렉터리 안의 자손은 위 검증을 거치지 않는다. 러너가 스캔하며 이것으로 걸러 blocked 자손을 복사·삭제·
  // 이동하지 않는다.
  isPathBlocked: (p) => isFileJobPathBlocked(fileJobPathPolicy, p),
  // FR-FOP-007: extraction limits and blocked extensions read at the time of the job, and its temp
  // files recorded with the uploads' so a restart deletes what a crash left (FR-FEX-023 AC-6).
  archive: {
    limits: () => fileService.extractLimits,
    isBlockedExtension: (name) => fileService.blockRules.blockedExtensions.includes(path.extname(name).toLowerCase()),
    tempRegistry: uploadTempRegistry,
  },
});
// DELETE /api/sessions/:id 는 onSessionDeleted 로 거두지만, 탭·워크스페이스 삭제, 탭 재시작, PTY 종료는
// 그 라우트를 거치지 않고 SessionManager 에서 바로 세션을 끝낸다. 그 경로의 작업이 주인 없는 세션에
// 대해 계속 돌지 않도록 모든 종료가 지나는 finalizer 에도 건다. 두 번 불려도 무해하다 — 취소는 abort 와 대기 해제뿐이고 둘 다 멱등이다.
// @req FR-FOP-003
sessionManager.addSessionFinalizedListener(({ sessionId }) => fileJobManager.cancelSessionJobs(sessionId));

// The session file write carries a whole document, so a parser left at the
// body-parser default of 100KB would refuse to save documents the read path
// serves. This bound is the transport allowance around the live maxFileSize;
// the file size itself is bounded by FileService, on the decoded content.
// @req IR-MDE-001
app.use(createJsonBodyParser(() => fileService?.maxFileSize ?? fileManagerConfig.maxFileSize));

// Keep-alive header for all responses
app.use((_req, res, next) => {
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Keep-Alive', 'timeout=120, max=1000');
  next();
});

// ============================================================================
// Routes Setup Function
// ============================================================================

const getRequestIp = (req: express.Request) => req.socket.remoteAddress ?? req.ip ?? '';
const isTunnelRequest = (req: Pick<express.Request, 'socket'>) => tunnelEntrance?.received(req) ?? false;
/** Whether internal details may be shown without a login. @req SEC-BGSTAB-014 AC-1 AC-4 */
const isLocalRequest = (req: express.Request) =>
  whyRequestIsRemote({ remoteAddress: getRequestIp(req), headers: req.headers, viaTunnel: isTunnelRequest(req) }) === null;

function setupRoutes(): void {
  // GET /health (no auth) and GET /api/runtime-config
  app.use(createHealthRoutes({
    isLocalRequest,
    startAttemptId: DAEMON_START_ATTEMPT_ID,
    stateGeneration: Number.isInteger(DAEMON_STATE_GENERATION) ? DAEMON_STATE_GENERATION : null,
    getProvenance: () => RUNTIME_PROVENANCE.toHealthView(SERVED_BUILD_ID),
    getAuthService: () => authService,
    getPublicRuntimeConfig: () => runtimeConfigStore.getPublicRuntimeConfig(inputReliabilityMode),
  }));

  app.use('/api/internal', createInternalShutdownRoutes({
    token: SHUTDOWN_TOKEN,
    performShutdown: performServerGracefulShutdown,
  }));

  // Auth routes (no auth required for login)
  const authRoutes = createAuthRoutes({
    getAuthService: () => authService,
    getTOTPService: () => totpService,
    getTwoFactorExternalOnly: () => runtimeConfigStore?.getEditableValues().twoFactor.externalOnly ?? false,
    getLocalhostNoAuth: () => runtimeConfigStore?.getEditableValues().auth.localhostNoAuth ?? false,
    getBootstrapSetupService: () => bootstrapSetupService,
    getRequestIp,
    isTunnelRequest,
  });
  app.use('/api/auth', authRoutes);
  // FR-WG-001, FR-WG-002: embedded WireGuard remote access (auth is enforced inside the router)
  app.use('/api/remote-access', createRemoteAccessRoutes({ getAuthService: () => authService, getRemoteAccessService }));

  // Protected session routes (auth required)
  const authMiddleware: express.RequestHandler = rememberAuthenticatedOrigin(createAuthMiddleware(() => authService), decisionWebOrigin);
  const settingsRoutes = createSettingsRoutes(settingsService);
  app.use('/api/settings', authMiddleware, settingsRoutes);
  const commandPresetRoutes = createCommandPresetRoutes(commandPresetService);
  app.use('/api/command-presets', authMiddleware, commandPresetRoutes);
  app.use('/api/loops', authMiddleware, createLoopRoutes(loopService));
  app.use('/api/todos', authMiddleware, createTodoRoutes(todoService));
  // FR-SBOARD-003: the sessions that need the user's hand; 503 while the board is off.
  app.use('/api/session-board', authMiddleware, createSessionBoardRoutes(() => sessionBoardFeature));
  // OBS-SBOARD-001 AC-2: before /api/session-meta, whose /:sessionKey takes any name.
  app.use('/api/session-meta/diagnostics', authMiddleware, createLeadInputRoutes(openAgentDesk));
  // IR-SBOARD-001: the session fields and projects, set by the signed-in user.
  app.use('/api/session-meta', authMiddleware, createSessionMetaRoutes(openSessionDesk));
  app.use('/api/projects', authMiddleware, createProjectRoutes(openSessionDesk));
  // OBS-BGSTAB-012 AC-6 AC-8: the browser's once-a-minute input latency summary, logged as one line while the log is on.
  app.use('/api/telemetry/input-latency', authMiddleware, createInputLatencyRoutes({ log: line => console.log(line), logEnabled: inputLatencyLogSetting }));
  // FR-MEM-014 AC-3, FR-MEM-025 AC-11: the registry and the context menu's set and clear, signed-in browsers only.
  app.use('/api/roles', authMiddleware, createRoleRoutes(memoryFeature?.ok ? memoryFeature.roles : undefined));
  // FR-MEM-021 AC-1 AC-3, FR-MEM-023 AC-7: the memory search state, also when memory.db could not be opened.
  app.use('/api/memory', authMiddleware, createMemoryRoutes(() => (memoryFeature?.ok
    ? memoryFeature.searchStatus()
    : unavailableSearchStatus(memoryFeature?.reason ?? 'memory.db has not been opened', new Date())), memoryFeature?.ok ? memoryFeature.memory : undefined));
  app.use('/api/usage-limits', authMiddleware, createUsageLimitsRoutes(usageLimitsService));
  // FR-DEC-001 AC-1 AC-9: the decision window, through DecisionService; 503 while decisions.db is off.
  // SEC-DEC-004 AC-1: frame tokens are issued behind the JWT; the frame route takes them without one.
  const decisionService = () => (decisionFeature?.ok ? decisionFeature.service : undefined);
  const decisionFrames = new DecisionFrameTokens();
  app.use('/api/decisions', authMiddleware, createDecisionRoutes(decisionService, decisionFrames));
  // IR-DEC-009, IR-TGS-001: answering decision requests and working with sessions in Telegram.
  app.use('/api/decision-telegram', authMiddleware, createDecisionTelegramRoutes(telegramDecisionBridge, screenActivity, telegramSessionChat));
  app.use('/api/decision-frames', createDecisionFrameRoutes(decisionService, decisionFrames));
  // @req FR-MSG-035 AC-4: a browser link carries no login header; the one-use token is the permission, so this goes first.
  const messengerFileTokens = new DownloadTokenStore();
  // @req FR-MSG-039 AC-2 AC-3: one HTML view token store for session files and a room's decision files.
  // @req SEC-BGSTAB-007 AC-8: it tells the tunnel from a browser on this computer.
  const htmlViewTokens = new HtmlViewTokenStore({ viaTunnel: isTunnelRequest });
  if (messengerRoomsRef) app.use('/api/messenger/file-links', createMessengerFileLinkRoutes({ rooms: messengerRoomsRef, tokens: messengerFileTokens }));
  if (messengerNetRef) app.use('/api/messenger', authMiddleware, createMessengerNetRoutes(messengerNetRef));
  if (messengerRoomsRef) {
    const net = messengerNetRef;
    // @req FR-MSG-031 AC-1 FR-MSG-035 AC-3: uploads and the file address, behind the login.
    app.use('/api/messenger', authMiddleware, createMessengerFileRoutes({ rooms: messengerRoomsRef, tokens: messengerFileTokens, htmlViews: htmlViewTokens }));
    app.use('/api/messenger', authMiddleware, createMessengerRoutes({
      rooms: messengerRoomsRef,
      ...(messengerLabelsRef ? { labels: messengerLabelsRef } : {}),
      ...(net ? {
        net,
        // FR-MSG-014 AC-6/AC-8: the window sees why receiving that is on is not open, and the port.
        lan: async () => lanStateView(await net.lan()),
      } : {}),
    }));
  }
  const terminalShortcutRoutes = createTerminalShortcutRoutes(terminalShortcutService);
  app.use('/api/terminal-shortcuts', authMiddleware, terminalShortcutRoutes);
  const recoveryOptionRoutes = createRecoveryOptionRoutes(recoveryOptionService, {
    onOptionUpdated: (option) => workspaceService.applyRecoveryOptionToTabs(option),
    onOptionDeleted: (id) => workspaceService.clearRecoveryMetadataForOption(id),
  });
  app.use('/api/recovery-options', authMiddleware, recoveryOptionRoutes);
  // FR-AITUI-011: agent command aliases.
  app.get('/api/agent-aliases', authMiddleware, (_req, res) => {
    res.json(agentAliasService.getAll());
  });
  app.put('/api/agent-aliases', authMiddleware, async (req, res) => {
    try {
      const body = (req.body ?? {}) as { claude?: unknown; codex?: unknown };
      const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : undefined);
      res.json(await agentAliasService.update({ claude: list(body.claude), codex: list(body.codex) }));
    } catch (error) {
      const status = error instanceof AppError ? 400 : 500;
      res.status(status).json({ error: { code: error instanceof AppError ? error.code : 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error) } });
    }
  });
  // FR-AITUI-007 / FR-AITUI-008: session save and resume after restart.
  app.use('/api/session-snapshot', authMiddleware, createSessionSnapshotRoutes(sessionSnapshotService));

  // @req SEC-MCP-005 AC-6: the external session API takes only its own tokens; managing them needs the web login.
  const externalApiCalls = createExternalApiCallRecord();
  externalApiRoutes = createExternalApiRoutes({
    store: () => externalApiTokens,
    calls: externalApiCalls,
    api: createExternalSessionApi({
      sessions: () => externalSessionsOf(workspaceService.getState(), (sessionId) => sessionManager.getSession(sessionId)),
      roles: () => (memoryFeature?.ok ? memoryFeature.roles : undefined),
      board: () => sessionDesk,
      readText: (sessionId, lines) => sessionManager.readTerminalText(sessionId, lines),
      bracketedPaste: (sessionId) => sessionManager.getBracketedPasteMode(sessionId),
      deliver: createMcpGatewayDelivery(),
    }),
  });
  app.use('/api/external/v1', externalApiRoutes.router);
  app.use('/api/mcp-control/external-api', authMiddleware, createExternalApiTokenRoutes({
    store: () => externalApiTokens,
    calls: externalApiCalls,
    workspaces: () => workspaceService.getState().workspaces.map(({ id, name }) => ({ id, name })),
  }));

  app.all('/webhook/agent', async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(webhookInvocationService, 'invokeWebhook', {
        method: req.method,
        path: req.path,
        url: req.originalUrl,
        remoteAddress: req.ip ?? req.socket.remoteAddress ?? '',
        headers: req.headers,
        query: req.query,
        body: req.body,
        prompt: asString(asRecord(req.body).prompt),
      }));
      sendMcpControlRouteResult(res, result, result.ok === false ? undefined : 202);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.get('/api/mcp-control/config', authMiddleware, async (_req, res) => {
    try {
      const control = asRecord(await callMcpControlRoute(mcpControlService, 'getConfig', { auth: { type: 'browser-jwt' } }));
      if (isMcpControlRouteFailure(control)) {
        sendMcpControlRouteResult(res, control);
        return;
      }
      const webhook = asRecord(await callMcpControlRoute(webhookInvocationService, 'getWebhookConfig', {}));
      if (isMcpControlRouteFailure(webhook)) {
        sendMcpControlRouteResult(res, webhook);
        return;
      }
      const toolStatus = asRecord(await callMcpControlRoute(mcpToolServiceForStatus, 'getStatus', {}));
      const recentAuditEvents = Array.isArray(toolStatus.recentAuditEvents)
        ? toolStatus.recentAuditEvents.map(item => asRecord(item))
        : [];
      res.json({
        ...control,
        webhookRateLimit: webhook.rateLimit,
        recentAuditEvents,
      });
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.patch('/api/mcp-control/config', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await applyMcpControlConfigPatch({
        body: req.body,
        controlService: mcpControlService,
        webhookService: webhookInvocationService,
        configStore: mcpControlConfigStore,
      }));
      // FR-MCP-016: a changed IP list or transport applies to links already open, too (AC-9: LAN links stay).
      if (result.ok !== false) peerLinkManagerRef?.dropInbound();
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  // FR-MCP-020: the peer link settings and link state (Tools > MCP settings > Remote links).
  app.get('/api/mcp-control/peers', authMiddleware, (_req, res) => {
    if (!peerLinkControl) {
      res.status(503).json({ ok: false, code: 'MCP_PEER_UNAVAILABLE' });
      return;
    }
    res.json(peerLinkControl.get());
  });

  app.put('/api/mcp-control/peers', authMiddleware, async (req, res) => {
    if (!peerLinkControl) {
      res.status(503).json({ ok: false, code: 'MCP_PEER_UNAVAILABLE' });
      return;
    }
    try {
      const result = await peerLinkControl.update(asRecord(req.body));
      res.status(result.ok === false ? 400 : 200).json(result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  // FR-MCP-024 AC-4: "trust the new certificate" forgets the remembered one; the link reconnects.
  app.post('/api/mcp-control/peers/:name/trust-certificate', authMiddleware, async (req, res) => {
    if (!peerLinkControl) {
      res.status(503).json({ ok: false, code: 'MCP_PEER_UNAVAILABLE' });
      return;
    }
    try {
      const result = await peerLinkControl.forgetFingerprint(String(req.params.name));
      res.status(result.ok === false ? 404 : 200).json(result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  // FR-MCP-024 AC-6: the MCP key again, for a signed-in user. Never logged.
  app.get('/api/mcp-control/access-key', authMiddleware, (_req, res) => {
    if (!mcpFixedAccessKeyVaultRef) {
      res.status(503).json({ ok: false, code: 'MCP_CONTROL_UNAVAILABLE' });
      return;
    }
    const result = mcpFixedAccessKeyVaultRef.reveal();
    res.set('Cache-Control', 'no-store');
    res.status(result.ok ? 200 : 404).json(result);
  });

  app.post('/api/mcp-control/access-key/rotate', authMiddleware, async (_req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(mcpControlService, 'rotateFixedAccessKey', {
        auth: { type: 'browser-jwt' },
      }));
      // FR-MCP-016: links opened with the old key must authenticate again (AC-9: LAN links stay).
      if (result.ok !== false) peerLinkManagerRef?.dropInbound();
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.get('/api/mcp-control/agents', authMiddleware, async (_req, res) => {
    try {
      const listProfiles = agentCommandProfileService?.listProfiles as (() => Promise<unknown[]>) | undefined;
      res.json({ agents: listProfiles ? await listProfiles() : [] });
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.post('/api/mcp-control/agents', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(mcpControlService, 'createAgentProfile', {
        ...asRecord(req.body),
        auth: { type: 'browser-jwt' },
      }));
      sendMcpControlRouteResult(res, result, result.ok === false ? undefined : 201);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.patch('/api/mcp-control/agents/:id', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(mcpControlService, 'updateAgentProfile', {
        ...asRecord(req.body),
        id: req.params.id,
        auth: { type: 'browser-jwt' },
      }));
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.delete('/api/mcp-control/agents/:id', authMiddleware, async (req, res) => {
    try {
      const deleteProfile = agentCommandProfileService?.deleteProfile as ((id: string) => Promise<unknown>) | undefined;
      const result = asRecord(deleteProfile ? await deleteProfile(req.params.id) : { ok: false, code: 'AGENT_PROFILE_NOT_FOUND' });
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.get('/api/mcp-control/webhooks', authMiddleware, async (_req, res) => {
    try {
      const rawResult = await callMcpControlRoute(webhookInvocationService, 'listWebhookKeys', {});
      const result = asRecord(rawResult);
      if (isMcpControlRouteFailure(result)) {
        sendMcpControlRouteResult(res, result);
        return;
      }
      const webhooks = Array.isArray(rawResult) ? rawResult : Array.isArray(result.webhooks) ? result.webhooks : [];
      res.json({ webhooks: webhooks.map(sanitizeWebhookPublicRecord) });
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.post('/api/mcp-control/webhooks', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(webhookInvocationService, 'createWebhookKey', req.body));
      sendMcpControlRouteResult(res, result.ok === false ? result : flattenWebhookCredentialResult(result), 201);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.post('/api/mcp-control/webhooks/:id/rotate', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(webhookInvocationService, 'rotateWebhookKey', {
        ...asRecord(req.body),
        id: req.params.id,
      }));
      sendMcpControlRouteResult(res, result.ok === false ? result : flattenWebhookCredentialResult(result));
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.delete('/api/mcp-control/webhooks/:id', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(webhookInvocationService, 'revokeWebhookKey', { id: req.params.id }));
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.get('/api/mcp-control/sessions', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(mcpControlService, 'listSessions', {
        query: asString(req.query.query),
        includeSelf: parseBooleanQuery(req.query.includeSelf, true),
        actorSessionKey: asString(req.query.actorSessionKey),
        auth: { type: 'browser-jwt' },
      }));
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.post('/api/mcp-control/sessions/search-test', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(mcpControlService, 'searchTest', {
        ...asRecord(req.body),
        auth: { type: 'browser-jwt' },
      }));
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.patch('/api/mcp-control/sessions/:sessionKey/alias', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(mcpControlService, 'setSessionAlias', {
        ...asRecord(req.body),
        sessionKey: req.params.sessionKey,
        auth: { type: 'browser-jwt' },
      }));
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.post('/api/mcp-control/sessions/:sessionKey/claim-code', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(mcpControlService, 'createSessionClaimCode', {
        ...asRecord(req.body),
        sessionKey: req.params.sessionKey,
        auth: { type: 'browser-jwt' },
      }));
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.post('/api/mcp-control/sessions/:sessionKey/reply-test', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(mcpControlService, 'replyTest', {
        ...asRecord(req.body),
        sessionKey: req.params.sessionKey,
        auth: { type: 'browser-jwt' },
      }));
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.post('/api/mcp-control/sessions/:sessionKey/close', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(mcpControlService, 'closeSession', {
        ...asRecord(req.body),
        sessionKey: req.params.sessionKey,
        auth: { type: 'browser-jwt' },
      }));
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.patch('/api/mcp-control/sessions/:sessionKey/status', authMiddleware, async (req, res) => {
    try {
      const result = asRecord(await callMcpControlRoute(mcpControlService, 'updateAgentStatus', {
        ...asRecord(req.body),
        sessionKey: req.params.sessionKey,
        auth: { type: 'browser-jwt' },
      }));
      sendMcpControlRouteResult(res, result);
    } catch (error) {
      sendMcpControlRouteError(res, error);
    }
  });

  app.get('/api/sessions/telemetry', authMiddleware, (_req, res) => {
    const wsRouter = app.get('wsRouter') as WsRouter | undefined;
    res.json({
      sessions: sessionManager.getObservabilitySnapshot(),
      ws: wsRouter?.getObservabilitySnapshot() ?? null,
    });
  });
  const requireExistingDebugSession = ensureDebugCaptureSessionExists(sessionManager);
  const invokeTerminalAuthorityDebugHandler = (
    handlerName: TerminalAuthorityDebugHandlerName,
  ): express.RequestHandler => (req, res, next) => {
    const service = app.get('terminalAuthorityDebugService') as
      | Partial<Record<TerminalAuthorityDebugHandlerName, express.RequestHandler>>
      | undefined;
    const handler = service?.[handlerName];
    if (!handler) {
      res.status(503).json({
        error: {
          code: 'TERMINAL_AUTHORITY_DEBUG_UNAVAILABLE',
          message: 'Terminal authority debug service is not initialized',
        },
      });
      return;
    }
    try {
      Promise.resolve(handler(req, res, next)).catch(next);
    } catch (error) {
      next(error);
    }
  };
  registerTerminalAuthorityDebugRoutes({
    registrar: app as unknown as Parameters<typeof registerTerminalAuthorityDebugRoutes>[0]['registrar'],
    authMiddleware: authMiddleware as unknown as Parameters<typeof registerTerminalAuthorityDebugRoutes>[0]['authMiddleware'],
    requireLocalDebugCapture: requireLocalDebugCapture as unknown as Parameters<typeof registerTerminalAuthorityDebugRoutes>[0]['requireLocalDebugCapture'],
    requireExistingDebugSession: requireExistingDebugSession as unknown as Parameters<typeof registerTerminalAuthorityDebugRoutes>[0]['requireExistingDebugSession'],
    handleTestIsolation: invokeTerminalAuthorityDebugHandler('handleTestIsolation') as unknown as Parameters<typeof registerTerminalAuthorityDebugRoutes>[0]['handleTestIsolation'],
    handleRollback: invokeTerminalAuthorityDebugHandler('handleRollback') as unknown as Parameters<typeof registerTerminalAuthorityDebugRoutes>[0]['handleRollback'],
    handleFault: invokeTerminalAuthorityDebugHandler('handleFault') as unknown as Parameters<typeof registerTerminalAuthorityDebugRoutes>[0]['handleFault'],
  });
  /**
   * OPS-BGSTAB-012 — the terminal-path gate key backup.
   *
   * Behind the same guard as the other debug reads: authenticated AND loopback-only. That
   * is the trust boundary this artifact wants -- readable by someone on the host running a
   * rollback drill, not published. AC-7 declined to widen `/api/runtime-config`, and this
   * is why it did not need to: two of the six keys have no public surface and are read
   * here from the store in-process.
   *
   * Read-only by construction: it reports, and there is no route that applies one back.
   */
  app.get('/api/debug/gate-key-backup', authMiddleware, requireLocalDebugCapture, (_req, res) => {
    const state = collectTerminalPathGateKeyState({
      effectiveValues: runtimeConfigStore.getTerminalPathGateKeyValues(),
      rawConfig: getRawConfigSnapshot(),
      // The router took this from module-top-level `config` at boot, while the store
      // reassigns its own copy on reload. Where they differ the artifact records both.
      consumerValues: { terminalWireFormat: config.realtime?.terminalWireFormat },
    });

    res.json(buildTerminalPathGateKeyBackup(
      state,
      {
        serverBuild: `node-${process.version}`,
        configSourcePath: getConfigPath(),
        schemaShapeId: createTerminalPathGateKeySchemaShapeId(),
        rawConfigCapturedAt: getRawConfigSnapshotCapturedAt(),
      },
      new Date(),
    ));
  });

  app.get('/api/sessions/debug-capture/:id', authMiddleware, requireLocalDebugCapture, requireExistingDebugSession, (req, res) => {
    const wsRouter = app.get('wsRouter') as WsRouter | undefined;
    const sessionId = req.params.id;
    const limit = Math.max(1, Math.min(500, Number.parseInt(String(req.query.limit ?? '200'), 10) || 200));
    res.json({
      sessionId,
      enabled: sessionManager.isDebugCaptureEnabled(sessionId),
      server: sessionManager.getDebugCapture(sessionId, limit),
      replay: sessionManager.isDebugCaptureEnabled(sessionId)
        ? wsRouter?.getDebugReplayEvents(sessionId, limit) ?? []
        : [],
    });
  });
  app.post('/api/sessions/debug-capture/:id/enable', authMiddleware, requireLocalDebugCapture, requireExistingDebugSession, (req, res) => {
    const wsRouter = app.get('wsRouter') as WsRouter | undefined;
    sessionManager.enableDebugCapture(req.params.id);
    wsRouter?.enableDebugReplayCapture(req.params.id);
    res.status(204).send();
  });
  app.delete('/api/sessions/debug-capture/:id', authMiddleware, requireLocalDebugCapture, requireExistingDebugSession, (req, res) => {
    const wsRouter = app.get('wsRouter') as WsRouter | undefined;
    sessionManager.disableDebugCapture(req.params.id);
    sessionManager.clearDebugCapture(req.params.id);
    wsRouter?.disableDebugReplayCapture(req.params.id);
    wsRouter?.clearReplayEvents(req.params.id);
    res.status(204).send();
  });
  const sessionRoutes = createSessionRoutes({
    onSessionDeleting: (sessionId) => workspaceService.markSessionStoppedByDirectDelete(sessionId),
    onSessionDeleted: (sessionId) => fileJobManager.cancelSessionJobs(sessionId),
  });
  app.use('/api/sessions', authMiddleware, sessionRoutes);

  // Workspace routes (auth required, Step 7)
  const workspaceRoutes = createWorkspaceRoutes(workspaceService);
  app.use('/api/workspaces', authMiddleware, workspaceRoutes);

  // File manager routes (auth required, same base path)
  const fileRoutes = createFileRoutes(fileService);
  app.use('/api/sessions', authMiddleware, fileRoutes);
  // FR-GIT-001..008: read-only git views of a session's repository (polled by visible chips and windows).
  const gitService = new GitService({
    sessions: sessionManager,
    listSessionIds: () => sessionManager.getAllSessions().map((s) => s.id),
    // FR-GIT-017 AC-8: a coding agent in the foreground of a session working in the worktree.
    sessionAgent: (id) => {
      const session = sessionManager.getSession(id);
      return session ? { name: session.name, agentRunning: !!sessionManager.getAgentRuntimeInfo(id)?.foregroundAppId } : null;
    },
    watchRepo: createRepoWatcher(),
    // PERF-GIT-001 AC-11: the time limits come from the settings at each command.
    runGit: createGitRunner({
      timeouts: () => {
        const { gitQuickTimeoutMs, gitTimeoutMs } = runtimeConfigStore.getEditableValues().fileManager;
        return { quickMs: gitQuickTimeoutMs, ms: gitTimeoutMs };
      },
    }),
  });
  app.use('/api/sessions', authMiddleware, createGitRoutes(gitService));
  // FR-FEX-021: the token route checks the path behind the JWT; the download link carries only
  // the single-use token, so the browser can save the file itself.
  const downloadTokens = new DownloadTokenStore();
  app.use('/api/sessions', authMiddleware, createDownloadTokenRoutes(fileService, downloadTokens));
  // FR-FEX-025: several items or a directory as one ZIP, from the same single-use token store.
  const zipArchives = new ZipArchiveService(fileService);
  app.use('/api/sessions', authMiddleware, createZipRoutes(downloadTokens, zipArchives));
  app.use('/api/downloads', createDownloadRoutes(downloadTokens, zipArchives));
  // FR-FEX-023: raw-byte uploads. The JSON body parser only reads application/json, so the
  // octet-stream body reaches this route untouched and streams to disk.
  app.use('/api/sessions', authMiddleware, createUploadRoutes(fileService, { registry: uploadTempRegistry }));
  // FR-FOP-007, FR-FEX-027 AC-5: the extraction pre-count; the extraction itself is a file job.
  app.use('/api/sessions', authMiddleware, createArchiveRoutes(fileService));
  // SEC-MDE-002: the HTML viewer. Tokens are issued behind the JWT; the view route serves the
  // session folder by token alone and replaces the security headers with its sandbox policy.
  const htmlViewRoutes = createHtmlViewRoutes(fileService, htmlViewTokens, {
    auth: authMiddleware,
    isInstallationFile: createInstallationFileGuard(INSTALLATION_FILES),
    ...(messengerRoomsRef ? { blobs: messengerRoomsRef } : {}),
  });
  app.use('/api/sessions', authMiddleware, htmlViewRoutes.sessionRouter);
  app.use('/api/html-view', htmlViewRoutes.viewRouter);
  // @req SEC-BGSTAB-008 AC-7: these links work without a login token, so ending the logins does not end them.
  authService.onPasswordChanged(() => { for (const tokens of [messengerFileTokens, downloadTokens, htmlViewTokens]) tokens.clear(); });

  // File job routes (auth required) — 복사·이동·삭제 작업. 진행은 WebSocket 세션 방송으로 간다.
  app.use('/api/file-jobs', authMiddleware, createFileJobRoutes(fileJobManager, fileJobPathPolicy));

  console.log('[Routes] API routes configured');
  console.log('  - GET  /health (public)');
  console.log('  - POST /api/auth/login (public)');
  if (totpService?.isRegistered()) {
    console.log('  - POST /api/auth/verify (public, TOTP)');
  }
  console.log('  - POST /api/auth/logout (protected)');
  console.log('  - POST /api/auth/refresh (protected)');
  console.log('  - GET  /api/auth/status (protected)');
  console.log('  - GET  /api/settings (protected)');
  console.log('  - PATCH /api/settings (protected)');
  console.log('  - /api/command-presets/* (protected)');
  console.log('  - /api/terminal-shortcuts/* (protected)');
  console.log('  - /api/sessions/* (protected)');
  console.log('  - /api/sessions/:id/cwd (protected, File API)');
  console.log('  - /api/sessions/:id/files (protected, File API)');
}

// ============================================================================
// Error Handling
// ============================================================================

// IR-MCP-007 AC-3: a body the shared parser refused still answers in the external API's own shape.
app.use('/api/external/v1', ((err, req, res, next) => (
  externalApiRoutes ? externalApiRoutes.onError(err, req, res, next) : next(err))) as express.ErrorRequestHandler);

app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[Error]', err.message);
  if (req.path === '/mcp') {
    res.status(400).type('application/json; charset=utf-8').json({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32700,
        message: 'Parse error',
        data: { code: 'MCP_JSON_PARSE_ERROR' },
      },
    });
    return;
  }
  // @req IR-MDE-001
  if (respondIfRequestEntityTooLarge(err, res)) {
    return;
  }
  // @req SEC-BGSTAB-003 AC-1
  if (respondIfUnsupportedBodyEncoding(err, res)) {
    return;
  }
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
});

// ============================================================================
// Server Initialization
// ============================================================================

async function startServer(): Promise<void> {
  try {
    // ====================================================================
    // FR-BGSTAB-030 AC-1. Say it FIRST, before anything that might fail.
    //
    // The decryption failure that a foreign config produces is thrown from
    // inside AuthService a few lines below, and measured 2026-09-20 that is
    // the only thing the operator sees. Printing the provenance after it
    // would mean the one message that explains the crash never appears.
    // ====================================================================
    for (const line of formatForeignRootWarning(RUNTIME_PROVENANCE)) {
      console.warn(line);
    }

    // ========================================================================
    // Initialize Crypto Service (Phase 2)
    // ========================================================================
    // @req SEC-BGSTAB-007 AC-2 AC-5: before any store reads its file, so each one finds its values
    // under the installation's key. Throws, and so stops the start, when that key is not the one
    // the config was written with.
    const installationCrypto = openInstallationCrypto(getConfigPath());
    const authRestored = protectStoredSecrets({
      configPath: getConfigPath(),
      dataDir: path.join(process.cwd(), 'data'),
      totpSecretPath: resolveTotpSecretFilePath(TOTP_SECRET_FILE_PATH),
    }, installationCrypto);
    // @req SEC-BGSTAB-013 AC-5: the password was hidden when the config was loaded.
    if (authRestored) config.auth = loadConfigFromPath(getConfigPath()).auth;
    cryptoService = installationCrypto;
    console.log('[Crypto] CryptoService initialized');

    // ========================================================================
    // Initialize Runtime Settings Services (Step 5)
    // ========================================================================
    runtimeConfigStore = new RuntimeConfigStore(config, process.platform, {
      terminalResourcePolicy: {
        observation: 'observe',
        authority: terminalResourcePolicyRuntimeAuthority,
      },
    });
    const configRepository = new ConfigFileRepository();
    sessionManager.assertRuntimePtyCapabilities();
    await sessionManager.warmPowerShellWinptyCapability();

    // ========================================================================
    // Initialize Auth Service (Phase 2)
    // ========================================================================
    const authConfig = config.auth || {
      password: '',
      durationMs: 604800000,
      jwtSecret: ''
    };
    authService = new AuthService(authConfig, cryptoService, { statePath: DEFAULT_AUTH_STATE_PATH });
    if (!authConfig.jwtSecret) {
      const encryptedJwtSecret = authService.getEncryptedJwtSecret();
      configRepository.persistAuthSecrets({ authJwtSecret: encryptedJwtSecret });
      authConfig.jwtSecret = encryptedJwtSecret;
      console.log('[Auth] Persisted generated JWT secret');
    }
    bootstrapSetupService = new BootstrapSetupService({
      authService,
      cryptoService,
      configRepository,
      getConfiguredAllowedIps: () => config.bootstrap?.allowedIps ?? [],
    });

    // ========================================================================
    // Initialize TOTP Service (Step 6 — FR-102)
    // ========================================================================
    if (config.twoFactor?.enabled) {
      applyTwoFactorRuntime(config, [], { initialStartup: true });
    } else {
      console.log('[TOTP] TOTP is disabled');
    }

    fileService = new FileService(sessionManager, fileManagerConfig);
    const staleUploads = await uploadTempRegistry.cleanupStale();
    if (staleUploads.length > 0) console.log(`[Upload] Removed ${staleUploads.length} temporary upload file(s) left by a previous run`);
    settingsService = new SettingsService({
      runtimeConfigStore,
      configRepository,
      cryptoService,
      authService,
      getFileService: () => fileService,
      sessionManager,
      getWsRouter: () => app.get('wsRouter') as WsRouter | undefined,
      updateTwoFactorRuntime: (nextConfig, changedKeys) => applyTwoFactorRuntime(nextConfig, changedKeys),
      // FR-AITUI-019 AC-3: a changed auto save interval or retention applies without a restart.
      onSessionSaveSettings: (settings) => {
        sessionSaveSettings = settings;
        sessionSnapshotService?.configureAutoSave(settings.autoSave);
      },
      // FR-MEM-023 AC-1 AC-4: the memory switch applies without a restart.
      onMemorySettings: () => {
        if (memoryFeature?.ok) memoryFeature.syncMemoryEnabled();
      },
      // FR-SBOARD-024 AC-1: the session board closes or opens without a restart, after the answer to the save.
      onSessionBoardSettings: () => { void sessionBoardSwitch?.follow(); },
      // OBS-BGSTAB-012 AC-8: the input latency log switch applies without a restart.
      // Replay events already in the router's ring happened while it was off and are not counted.
      onDiagnosticsSettings: (settings) => serverInputLatencyTelemetry.setEnabled(
        settings.inputLatencyLog,
        (app.get('wsRouter') as WsRouter | undefined)?.getObservabilitySnapshot().recentReplayEvents,
      ),
    });
    commandPresetService = new CommandPresetService();
    await commandPresetService.initialize();
    console.log('[CommandPreset] CommandPresetService initialized');
    terminalShortcutService = new TerminalShortcutService();
    await terminalShortcutService.initialize();
    console.log('[TerminalShortcut] TerminalShortcutService initialized');
    recoveryOptionService = new RecoveryOptionService();
    await recoveryOptionService.initialize();
    console.log('[RecoveryOption] RecoveryOptionService initialized');
    agentAliasService = new AgentAliasService();
    await agentAliasService.initialize();
    sessionManager.setAgentAliasResolver((executable) => agentAliasService.resolve(executable));

    // ========================================================================
    // Initialize Workspace Service (Step 7)
    // ========================================================================
    workspaceService = new WorkspaceService(sessionManager, { recoveryOptionService });
    await workspaceService.initialize();
    // FR-LOOP-004 AC-7: loaded before the session save, which leaves the loops' workspaces out.
    loopService = new LoopService({ runtime: createLoopRuntime() });
    await loopService.initialize();
    // FR-TODO-001 AC-5: every change tells the browsers, which read the list again.
    todoService = new TodoService({
      onChange: () => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll('todos:changed', {}),
    });
    await todoService.initialize();
    // FR-DEC-027 AC-5 (D-051): one search worker host, made once, for memory search and decision search.
    const memoryFile = path.resolve('./data/memory.db');
    const searchHost = createSharedSearchHost(memoryFile);
    // #287 (CON-MEM-001): after the workspaces, so the role check never reads an empty tab list.
    memoryFeature = await startMemoryFeature({
      file: memoryFile,
      searchHost,
      workspaces: workspaceService,
      // FR-MCP-031 AC-10: the session board opens later and can be switched off, so it is asked at each message.
      assignedSupervisorOf: (sessionKey) => sessionDesk?.agents.assignedSupervisorOf(sessionKey) ?? null,
      broadcast: (type, data) => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll(type, data),
      // FR-MEM-023 AC-4: one source, the runtime settings; a saved change calls syncMemoryEnabled.
      memoryEnabled: memoryEnabledSetting,
    });
    if (memoryFeature.ok) console.log('[Memory] memory.db opened');
    else console.warn(`[Memory] memory and role tools are off: ${memoryFeature.reason}`);
    // FR-DEC-001 AC-8 AC-9, DR-DEC-001 AC-1: data/decisions.db; a store that cannot open turns off only decisions.
    decisionFeature = await startDecisionFeature({
      cwd: process.cwd(),
      workspaces: workspaceService,
      broadcast: (type, data) => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll(type, data),
      // FR-SBOARD-001 AC-3
      onChanged: (id) => {
        if (sessionBoardFeature?.ok) sessionBoardFeature.poke();
        telegramDecisionBridge?.changed(id);
      },
      // FR-DEC-006 AC-1 AC-3: decisions paste through the messenger's trusted paster with a source of their own.
      paster: createDecisionPaster(createTrustedPaster(DECISION_PASTE_SOURCE, 'decision', 'Decision', { avoidChoices: true })),
      terminal: { read: readDecisionTerminal },
      deliveryQueue: sessionTypingQueue,
      prepare: createDecisionPrepare(mcpMainConversationGate, mcpCurrentSessionId),
      exclusive: mcpSessionExclusive,
      searchIndex: decisionSearchIndexOn(searchHost),
    });
    if (decisionFeature.ok) console.log('[Decision] decisions.db opened');
    else console.warn(`[Decision] decision requests are off: ${decisionFeature.reason}`);
    // SEC-TGS-001: off, with no session allowed, until the user turns it on in the settings.
    telegramSessionChat = new TelegramSessionChat({
      file: path.join(process.cwd(), 'data', 'telegram-session.json'),
      tabs: () => (workspaceService.isInitialized() ? sessionChatTabs(workspaceService.getState()) : null),
      roleOf: (sessionKey) => (memoryFeature?.ok ? memoryFeature.roles.roleOf(sessionKey) : null),
      terminal: { read: readDecisionTerminal },
      queue: sessionTypingQueue,
      exclusive: mcpSessionExclusive,
      mainConversation: mcpMainConversationGate,
      paste: createTrustedPaster('telegram-session', 'telegram', 'Telegram sessions', { preview: false, avoidChoices: true }),
      files: createTelegramSessionFiles({ fs: createNodeBlobFs(), host: createMessengerAgentFiles() }),
      restoring: sessionAgents.mayReturn,
      link: () => telegramDecisionBridge,
    });
    await telegramSessionChat.initialize();
    workspaceService.onTabsRemoved((sessionKeys) => telegramSessionChat.tabsRemoved(sessionKeys));
    // SEC-DEC-005: off until the user turns it on in the settings.
    telegramDecisionBridge = new TelegramDecisionBridge({
      service: () => (decisionFeature?.ok ? decisionFeature.service : undefined),
      file: path.join(process.cwd(), 'data', 'decision-telegram.json'),
      cipher: { encrypt: (plain) => cryptoService.encrypt(plain), decrypt: (stored) => cryptoService.decrypt(stored) },
      watching: () => screenActivity.watching(),
      createApi: (token) => createTelegramBotApi(token),
      sideChat: telegramSessionChat,
    });
    await telegramDecisionBridge.initialize();
    externalApiTokens = await openExternalApiTokenStore({ file: path.join(process.cwd(), 'data', 'external-api-tokens.json') });
    // DR-SBOARD-001 AC-1 AC-2: data/sessions.db; a store that cannot open turns off only the session board.
    sessionBoardSwitch = createSessionBoardSwitch({
      gatewayLines: sessionGatewayLines,
      enabled: () => sessionBoardSettingsOf(runtimeConfigStore.getEditableValues()).enabled,
      changed: (feature) => {
        sessionBoardFeature = feature;
        sessionDesk = feature.ok ? feature.desk : undefined;
        if (feature.ok) console.log('[SessionBoard] sessions.db opened');
        else console.warn(`[SessionBoard] the session board is off: ${feature.reason}`);
      },
      cwd: process.cwd(),
      sessions: readSessionBoardSources,
      screen: readSessionBoardScreen,
      tabs: () => workspaceService.getState().tabs,
      onTabCwdChanged: (listener) => workspaceService.onTabCwdChanged(listener),
      agents: {
        workspaces: () => workspaceService.getState().workspaces,
        roles: rolesOf(() => (memoryFeature?.ok ? memoryFeature.roles : undefined)),
        // FR-SBOARD-008 AC-1 AC-7
        holdReasons: (sessionKey) => reportHoldReasons(decisionHoldReasons(readDecisionTerminal(sessionKey, { forReport: true }), false), sessionManager.getSession(mcpCurrentSessionId(sessionKey))),
        agentForTyping: sessionAgentForTyping,
        deliver: reportDelivery(createMcpGatewayDelivery()),
      },
      decisions: () => (decisionFeature?.ok ? decisionFeature.service.pendingByRequester() : new Map()),
      broadcast: (type, data) => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll(type, data),
    });
    workspaceService.onTabsRemoved(() => { if (sessionBoardFeature.ok) sessionBoardFeature.poke(); });
    // FR-SBOARD-005 AC-1
    workspaceService.onTabsRemoved((sessionKeys) => sessionDesk?.tabsRemoved(sessionKeys));
    // FR-SBOARD-024 AC-6: also while the board is off.
    workspaceService.onTabsRemoved((sessionKeys) => sessionKeys.forEach((key) => sessionGatewayLines.drop(key)));
    await sessionBoardSwitch.follow();
    // FR-USAGE-005: polls local usage files; FR-USAGE-006 AC-4: alert secrets go through the config cipher.
    const usageSources = createUsageSources({
      // @req FR-USAGE-005 AC-5 FR-USAGE-008: the WSL folder is the default distribution's home unless
      // BUILDERGATE_AGENT_WSL_HOME names another, so only then does a default-distribution session hold it.
      wslHeld: (distro) => sessionsHoldDistro(sessionManager.listShellLaunches(), distro, process.env.BUILDERGATE_AGENT_WSL_HOME ? null : distro),
      shellStarts: (listener) => sessionManager.addShellStartListener(listener),
    });
    usageLimitsService = new UsageLimitsService({
      machine: os.hostname(),
      cipher: { encrypt: (plain) => cryptoService.encrypt(plain), decrypt: (stored) => cryptoService.decrypt(stored) },
      readReadings: () => usageSources.readReadings(),
      setClaudeCollection: (on) => usageSources.setClaudeCollection(on),
      claudeCollectionStatus: () => usageSources.claudeCollectionStatus(),
      // FR-SBOARD-013
      setClaudeCompactHook: (on) => usageSources.setClaudeCompactHook(on),
      sendGoogleChat: (config, text) => sendGoogleChat(config, text),
      sendTelegram: (config, text) => sendTelegram(config, text),
      watchUsage: (onChange) => usageSources.watchUsage(onChange),
      // @req FR-USAGE-005 AC-5: the browsers read the new values at once.
      onUsageChanged: () => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll('usage:changed', {}),
    });
    await usageLimitsService.initialize();
    // FR-AITUI-007/008: load the saved sessions before orphan recovery so the
    // tabs waiting to be resumed come back as shells instead of auto-recovering.
    sessionSnapshotService = new SessionSnapshotService({
      skipWorkspace: (workspaceId) => loopService.isScheduleWorkspace(workspaceId),
      listTabs: () => {
        const state = workspaceService.getState();
        const names = new Map(state.workspaces.map((workspace) => [workspace.id, workspace.name]));
        return state.tabs.map((tab) => ({ workspaceId: tab.workspaceId, workspaceName: names.get(tab.workspaceId) ?? '', tab }));
      },
      getRuntime: (sessionId) => sessionManager.getAgentRuntimeInfo(sessionId),
      // @req FR-AITUI-014 AC-12
      scheduleResume: (tabId, command, args, delayMs) => workspaceService.scheduleAgentResume(tabId, command, args, delayMs),
      resumeStaggerMs: workspaceService.getRestoreAgentStaggerMs(),
      // @req FR-MSG-004 AC-16
      markAgentForeground: (sessionId, agent) => {
        sessionManager.adoptProcessAgent(sessionId, agent);
      },
      // FR-AITUI-018 AC-6: a busy or closed tab is restored into a new tab in its saved workspace and folder.
      // FR-AITUI-022: and announced to open browsers, which otherwise showed it only after a reload.
      addTab: createRestoreTabOpener({
        listWorkspaces: () => workspaceService.getState().workspaces,
        addTab: (workspaceId, name, cwd) => workspaceService.addTab(workspaceId, undefined, name, cwd),
        broadcast: (event, data) => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll(event, data),
      }),
      // FR-SBOARD-005 AC-2
      onTabReplaced: (oldTabId, newTabId) => sessionDesk?.inheritTab(oldTabId, newTabId),
      // FR-AITUI-019 AC-1: read on every manual save, so a changed retention applies at the next save.
      retention: () => sessionSaveSettings.snapshotRetention,
      listProcesses,
      rootsFor: (cwd) => agentRootsForCwd(cwd),
      // FR-AITUI-013 AC-2: the commands registered in Tools › Agent commands.
      listLaunchers: () => {
        const aliases = agentAliasService.getAll();
        return {
          claude: [...aliases.claude.builtIn, ...aliases.claude.aliases],
          codex: [...aliases.codex.builtIn, ...aliases.codex.aliases],
          hermes: ['hermes'],
          opencode: ['opencode'],
        };
      },
    });
    await sessionSnapshotService.initialize();
    workspaceService.setAgentResumePendingChecker((tabId) => sessionSnapshotService.hasPendingForTab(tabId));
    // FR-AITUI-014 AC-8 (#242): a tab whose shell died after the save being restored comes back.
    workspaceService.setStoppedTabRecoveryChecker((tabId, stoppedAt) => sessionSnapshotService.stoppedAfterRestoreSave(tabId, stoppedAt));
    // FR-AITUI-014 AC-1: a saved tab reopens in the folder it was saved in.
    workspaceService.setRestoreCwdResolver((tabId) => sessionSnapshotService.restoreCwdFor(tabId));
    // PERF-BGSTAB-025 AC-3: the shell probe runs asynchronously; recovered tabs and the
    // first requests use its answers.
    await sessionManager.whenShellsDetected();
    const orphanTabs = await workspaceService.checkOrphanTabs();
    if (orphanTabs.length > 0) {
      console.log(`[Workspace] ${orphanTabs.length} orphan tab(s) recovered with saved CWD`);
    }
    // FR-AITUI-014 AC-2/AC-3: the saved agents and commands come back on their own, once.
    const restoreReport = await sessionSnapshotService.autoRestore();
    sessionAgents.restored();
    if (restoreReport.length > 0) {
      console.log(`[SessionSnapshot] Auto-restore: ${restoreReport.map((item) => `${item.tabName}=${item.result}`).join(', ')}`);
    }
    // FR-AITUI-016: the auto save timer, on unless the settings turned it off.
    sessionSnapshotService.configureAutoSave(sessionSaveSettings.autoSave);
    console.log('[Workspace] WorkspaceService initialized');

    const agentProfileService = createAgentCommandProfileService();
    agentCommandProfileService = agentProfileService;
    if (typeof agentProfileService.initialize === 'function') {
      await (agentProfileService.initialize as () => Promise<void>)();
    }
    const existingAgentProfiles = typeof agentProfileService.listProfiles === 'function'
      ? await (agentProfileService.listProfiles as () => Promise<unknown[]>)()
      : [];
    if (existingAgentProfiles.length === 0 && typeof agentProfileService.createProfile === 'function') {
      await (agentProfileService.createProfile as (input: unknown) => Promise<unknown>)({
        id: 'codex-env',
        displayName: 'Codex',
        command: 'codex',
        args: [],
        aliases: ['codex', 'builder'],
        isDefault: true,
        enabled: true,
        mcpClientConfigMode: 'env',
      });
    }

    const mcpClaimCodes = new Map<string, Record<string, unknown>>();
    const createMcpClaimCode = (request: unknown): StringRecord => issueMcpClaimCode(
      mcpClaimCodes,
      request,
      {
        now: () => new Date().toISOString(),
        ttlMs: 5 * 60 * 1000,
        maxEntries: 256,
      },
    );
    const agentTokenStore = createMcpAgentTokenStore();
    mcpControlConfigStore = createMcpControlConfigFileStore();
    const loadMcpControlConfig = mcpControlConfigStore.loadConfig as (() => Promise<unknown>) | undefined;
    const getMcpControlConfigDataPath = mcpControlConfigStore.getDataFilePath as (() => string) | undefined;
    const defaultMcpPort = Number.parseInt(process.env.BUILDERGATE_MCP_PORT ?? '3333', 10) || 3333;
    const initialMcpControlConfig = mergeStoredMcpControlConfig({
      enabled: true,
      bindMode: 'loopback',
      bindHost: '127.0.0.1',
      host: '127.0.0.1',
      port: defaultMcpPort,
      externalWhitelist: [],
      transportSecurity: 'none',
      trustedProxies: [],
      allowedOrigins: [],
    }, loadMcpControlConfig ? await loadMcpControlConfig() : {}, {
      dataPath: getMcpControlConfigDataPath?.(),
      warn: event => console.warn('[McpControlConfigStore] Ignoring invalid persisted MCP control config:', event),
    });
    const mcpPort = Number(initialMcpControlConfig.port ?? defaultMcpPort) || defaultMcpPort;
    // FR-MCP-024 AC-6: the MCP key is checked by hash and kept encrypted so it can be shown again.
    const mcpFixedAccessKeyVault = createMcpFixedAccessKeyVault({
      cipher: cryptoService,
      initial: {
        fixedAccessKeyHash: asString(initialMcpControlConfig.fixedAccessKeyHash),
        fixedAccessKeyEncrypted: asString(initialMcpControlConfig.fixedAccessKeyEncrypted),
      },
      persist: async (fields) => {
        const saveConfig = mcpControlConfigStore?.saveConfig as ((payload: unknown) => Promise<unknown>) | undefined;
        if (!saveConfig) return { ok: false, code: 'MCP_CONTROL_CONFIG_PERSIST_FAILED' };
        return asRecord(await saveConfig({ ...mcpControlSecurityConfig, ...fields }));
      },
    });
    mcpFixedAccessKeyVaultRef = mcpFixedAccessKeyVault;
    let mcpAgentLifecycleService: Record<string, unknown>;
    let mcpHandlerForListener: McpHttpHandler | null = null;
    // FR-MCP-016..FR-MCP-019: the peer link. Requests that arrive over it run as MCP tool calls of
    // this server; the key a dialer presents is checked like any MCP request (IP list, fixed key).
    const peerLinkStore = createPeerLinkFileStore({ crypto: cryptoService, hostName: os.hostname() });
    const initialPeerLinkSettings = await peerLinkStore.load();
    let peerToolService: StringRecord | null = null;
    const messengerKeys = createMessengerKeys({});
    const mcpAddressDenial = (record: StringRecord): string | null => {
      const evaluateAddress = mcpListenerController.evaluateAddress as (input: unknown) => unknown;
      const result = asRecord(evaluateAddress({ remoteAddress: asString(record.remoteAddress) ?? '', headers: asRecord(record.headers) }));
      return result.ok === false ? asString(result.code) ?? 'MCP_TRANSPORT_DENIED' : null;
    };
    // Contract §7: messenger keys first (they work with the fixed key off), then the fixed key.
    const authenticatePeerHello = createPeerHelloAuthenticator({
      keys: messengerKeys,
      checkAddress: (request) => mcpAddressDenial(asRecord(request)),
      // FR-MSG-014 AC-4: the allow list saved in the messenger settings, read per request.
      lanAddressAllowed: (address) => messengerLanRef?.isAllowed(address) ?? lanAddressAllowed(address),
      fixedKey: async (credential, request) => {
        const record = asRecord(request);
        const evaluateRequest = mcpListenerController.evaluateRequest as (input: unknown) => unknown;
        const evaluate = async (key: string) => asRecord(await evaluateRequest({
          method: 'GET',
          path: '/mcp/peer',
          headers: asRecord(record.headers),
          credential: classifyMcpBearerCredential(key),
          remoteAddress: asString(record.remoteAddress) ?? '',
        }));
        const result = asRecord(await (typeof credential === 'string' ? evaluate(credential) : mcpFixedAccessKeyVault.withProvenKey(credential, evaluate)));
        const actor = asRecord(result.actor);
        if (result.ok === false || actor.type !== 'mcp-fixed-access-key') {
          return { ok: false, code: 'PEER_AUTH_FAILED' };
        }
        return { ok: true, scopes: stringArray(actor.scopes) };
      },
    });
    // FR-MSG-008 AC-10/AC-11/AC-17: how the last hello of a node authenticated; the messenger learns it only
    // when the manager admits that connection (a hello can still be refused PEER_NAME_IN_USE after authenticate).
    // Declared limit (review FND-102): keyed by node name. It needs the manager to admit a connection in the same turn
    // as its authenticate resolves (pinned by peerLinkManager.test.ts, FND-102); even then, two hellos of one name whose
    // checks finish in the same batch of microtasks can mix up or lose the hand-off.
    const authenticatedHellos = new Map<string, PeerHello>();
    const authenticateHello = async (credential: MessengerCredential, request: unknown, node: string) => {
      const result = await authenticatePeerHello(credential, request, node);
      // FR-MSG-008 AC-10/AC-17: whether the node proved itself with a messenger key, and through which listener.
      if (result.ok) {
        const bound = messengerKeys.bound(credential);
        const messengerKey = bound?.node.toLowerCase() === node.toLowerCase();
        // FR-MSG-008 AC-10 (FND-601): a contact key tells the messenger the receiver now uses the key issued for its request.
        const contactKey = messengerKey && bound?.kind === 'contact';
        authenticatedHellos.set(node, { listener: acceptedThroughLanListener(request) ? 'lan' : 'mcp', messengerKey, contactKey });
      } else {
        authenticatedHellos.delete(node);
      }
      return result;
    };
    const peerLinkManager: PeerLinkManager = createPeerLinkManager({
      dial: dialPeerWebSocket,
      authenticate: authenticateHello,
      // @req SEC-MSG-003 AC-1
      authenticateProof: authenticateHello,
      // @req SEC-MSG-003 AC-4
      onKeyProven: (accessKey) => {
        void peerLinkControl?.learnKeyProof(accessKey).catch((error) => {
          console.warn('[MCP Peer]', JSON.stringify({ event: 'peer.key_proof.save_failed', message: error instanceof Error ? error.message : String(error) }));
        });
      },
      // @req SEC-MSG-003 AC-6
      onKeyReplaced: async (link, newKey) => {
        const result = await peerLinkControl?.replaceKey(link, newKey).catch((error) => {
          console.warn('[MCP Peer]', JSON.stringify({ event: 'peer.new_key.save_failed', message: error instanceof Error ? error.message : String(error) }));
        });
        return result?.ok === true;
      },
      // @req SEC-MSG-003 AC-6
      onNewKeyKept: (hello) => messengerKeys.keepNewKey(hello),
      callTool: async (tool, args, actor) => {
        // FR-MSG-008 AC-10 (D-008): the contact peer tools go to the messenger.
        const contactTool = CONTACT_PEER_TOOLS.get(tool);
        if (contactTool) return messengerNetRef ? contactTool(messengerNetRef, actor.peer, args) : { ok: false, code: 'MESSENGER_UNAVAILABLE' };
        // FR-MSG-009 AC-2: a room-key link reaches room peer tools of its own rooms only.
        const refused = guardMessengerPeerCall({ tool, args, actor }, messengerKeys.allowedRooms);
        if (refused) return refused;
        // Contract §3: the messenger's server-to-server calls; never MCP tools.
        if (isRoomPeerTool(tool)) {
          return messengerRoomsRef
            ? callRoomPeerTool(messengerRoomsRef, tool, args, actor as unknown as Record<string, unknown>)
            : { ok: false, code: 'MESSENGER_UNAVAILABLE' };
        }
        const callTool = peerToolService?.callTool as ((request: unknown) => Promise<unknown>) | undefined;
        if (!callTool) return { ok: false, code: 'MCP_PEER_UNAVAILABLE' };
        return asRecord(await callTool({ name: tool, arguments: args, actor }));
      },
      // FR-MCP-024 AC-3: the certificate an unpinned link met first is saved on the link.
      onFingerprintLearned: (name, url, fingerprint) => {
        void peerLinkControl?.learnFingerprint(name, url, fingerprint).catch((error) => {
          console.warn('[MCP Peer]', JSON.stringify({ event: 'peer.certificate.save_failed', peer: name, message: error instanceof Error ? error.message : String(error) }));
        });
      },
      onConnected: (info) => {
        const hello = info.direction === 'inbound' ? authenticatedHellos.get(info.name) : undefined;
        if (hello) {
          authenticatedHellos.delete(info.name);
          messengerNetRef?.notePeerHello(info.name, hello);
        }
        messengerNetRef?.onPeerConnected(info);
        messengerRoomsRef?.onLinkConnected(info.name);
      },
      // FR-MSG-008 AC-12/AC-14: the messenger settles a pair of links refused PEER_NAME_IN_USE.
      onRefused: (info) => messengerNetRef?.onPeerRefused(info),
      onDisconnected: (info) => messengerNetRef?.onPeerDisconnected(info),
      audit: (event) => console.info('[MCP Peer]', JSON.stringify(event)),
    }, initialPeerLinkSettings);
    peerLinkManagerRef = peerLinkManager;
    const peerLinks = createPeerLinkControl({
      store: peerLinkStore,
      initial: initialPeerLinkSettings,
      apply: (settings) => peerLinkManager.applySettings(settings),
      status: () => peerLinkManager.list(),
      // FR-MCP-020 AC-6 (#267): the remote links tab renames this server under the messenger's rename check.
      checkNodeName: (name) => messengerNetRef?.nodeNameRefusal(name) ?? null,
    });
    peerLinkControl = peerLinks;
    // FR-MSG-014 (decision A): a second listener on its own port, http or https (AC-3); the MCP listener is untouched.
    // Closing it destroys its upgraded sockets, so exactly the peers that came over it drop.
    const messengerLan = createLanReceiver({
      defaultPort: mcpPort + 1,
      open: ({ port, protocol }) => openLanPeerListener({
        port,
        protocol,
        sslConfig: config.ssl || { certPath: '', keyPath: '', caPath: '' },
        isAllowed: (address) => messengerLan.isAllowed(address),
        accept: (socket, request, challenge) => peerLinkManager.accept(socket, request, challenge),
        createChallenge: () => peerLinkManager.createChallenge(),
        // @req IR-MSG-001 AC-3: the https file address of a room file shares the LAN listener with the contact requests.
        contactRequest: (req, res) => roomFileRequests(req, res) || contactRequests(req, res),
      }),
      // FR-MSG-014 AC-6 (M2): an open contacts window refreshes when a retry opens the listener.
      onChange: () => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll('messenger:changed', { reason: 'lan-changed' }),
    });
    messengerLanRef = messengerLan;
    const messengerNet = createMessengerNet({
      keys: messengerKeys,
      peers: {
        nodeName: () => peerLinkManager.nodeName(),
        list: () => peerLinkManager.list(),
        dropPeer: (name) => peerLinkManager.dropPeer(name),
        call: (input) => peerLinkManager.call(input),
      },
      peerSettings: { get: () => peerLinks.settings(), update: (patch) => peerLinks.update(patch) },
      lan: messengerLan,
      certificateFingerprint: () => serverCertificateFingerprint,
      http: contactHttpClient,
      notify: (reason) => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll('messenger:changed', { reason }),
    });
    messengerNetRef = messengerNet;
    // FR-MSG-001..007, 009..013, 015: the rooms. Peer calls go over the same links with scope mcp:room.
    const findPeer = (node: string) => peerLinkManager.list().find((peer) => peer.name.toLowerCase() === node.toLowerCase());
    // @req FR-MSG-030 AC-13 AC-15: settings.json is read first; the logs and the file store then open in the directories
    // it names, or the messenger starts storage-unavailable when one of them is missing or belongs to another store.
    const messengerDataDir = path.resolve(DEFAULT_MESSENGER_DIR);
    const messengerFs = createNodeBlobFs();
    const messengerRoomStore = createFileRoomStore(messengerDataDir);
    const messengerSettingsAtStart = await messengerRoomStore.load();
    const messengerStorage = await resolveStorage(messengerFs, {
      settings: messengerSettingsAtStart.settings, dataDir: messengerDataDir, settingsUnreadable: messengerSettingsAtStart.settingsUnreadable,
    });
    const messengerDirs = messengerStorage.state === 'ready' ? messengerStorage.dirs : messengerStorageDirs(MESSENGER_SETTINGS_DEFAULTS, messengerDataDir);
    messengerRoomStore.setLogsRoot(messengerDirs.logsDir);
    if (messengerStorage.state !== 'ready') console.warn(`[Messenger] Storage unavailable (${messengerStorage.reason}): ${messengerStorage.path}`);
    // @req FR-MSG-028 FR-MSG-029 FR-MSG-035 AC-1 AC-7: the file store asks the room file index before it removes a file and
    // tells the rooms what it removed.
    const messengerFiles = createBlobStore({
      fs: messengerFs,
      root: messengerDirs.filesDir,
      storageLimitBytes: () => Number(messengerRoomsRef?.settingsView().storageLimitBytes ?? MESSENGER_SETTINGS_DEFAULTS.storageLimitBytes),
      references: {
        ready: () => messengerRoomsRef?.fileReferences().ready() ?? false,
        isReferenced: (id) => messengerRoomsRef?.fileReferences().isReferenced(id) ?? false,
      },
      onRemoved: (ids) => messengerRoomsRef?.onFilesRemoved(ids),
      state: messengerStorage.state === 'ready' ? 'open' : 'unavailable',
      log: (event) => console.warn('[Messenger]', JSON.stringify(event)),
    });
    const messengerFileGrants = createFileGrants({ secret: () => messengerKeys.fileGrantKey(), now: Date.now });
    const messengerRooms = createRoomService({
      store: messengerRoomStore,
      storage: { fs: messengerFs, dataDir: messengerDataDir, files: messengerFiles, status: messengerStorage },
      transport: {
        nodeName: () => peerLinkManager.nodeName(),
        isConnected: (node) => findPeer(node)?.state === 'connected',
        call: (node, tool, args) => peerLinkManager.call({ peer: findPeer(node)?.name ?? node, tool, arguments: args, scopes: ['mcp:room'] }),
      },
      sessions: {
        list: () => {
          const tabs = new Map(workspaceService.getState().tabs.map((tab) => [tab.sessionKey, tab]));
          return workspaceService.listMcpSessions(undefined, true).map((session) => {
            const sessionKey = asString(session.sessionKey) ?? '';
            const tab = tabs.get(sessionKey);
            return { sessionKey, name: asString(session.alias) ?? sessionKey, agent: tab ? sessionAgents.shown(tab) : null };
          }).filter((session) => session.sessionKey !== '');
        },
        // Security: room text is pasted only where an agent is now; a shell would run it.
        agentForTyping: sessionAgentForTyping,
      },
      // Contract §6: a trusted local caller of the MCP paste path; Enter only when the member asks for it.
      paster: { paste: createMessengerPaster() },
      notify: (change) => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll('messenger:changed', change),
      webhook: createWebhookNotifier(),
      net: messengerNet,
      keys: messengerKeys,
      // @req SEC-MSG-002 AC-2 AC-3: file grants signed with keys.json fileGrantKey; IR-MSG-001 AC-4: the pinned https getter.
      grants: messengerFileGrants,
      httpGet: createFileHttpGet(),
      // @req FR-MSG-037 FR-MSG-038: room.send files and room.file.save act in the calling session's folder.
      agentFiles: createMessengerAgentFiles(),
    });
    await messengerRooms.start();
    messengerRoomsRef = messengerRooms;
    await messengerFiles.start();
    // FR-MSG-021: room and person names shown on this server only.
    const messengerLabels = createLabelStore({
      notify: () => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll('messenger:changed', { reason: 'labels' }),
    });
    await messengerLabels.load();
    messengerLabelsRef = messengerLabels;
    messengerNet.setInviteRedeemer((payload) => messengerRooms.redeemInvite(payload));
    app.set('messengerKeys', messengerKeys);
    app.set('messengerNet', messengerNet);
    const lanAccess = (req: IncomingMessage) => (messengerLan.isAllowed(req.socket.remoteAddress ?? '') ? null : 'LAN_ADDRESS_DENIED');
    const contactRequests = createContactRequestRawHandler({
      handle: (call) => messengerNet.handleContactRequest(call),
      checkAccess: lanAccess,
    });
    // @req IR-MSG-001 AC-3 SEC-MSG-002 AC-3 AC-5: GET /mcp/room-file with a one-time grant, on the https LAN listener only.
    const roomFileRequests = createRoomFileRawHandler({
      grants: messengerFileGrants,
      files: messengerRooms,
      checkAccess: lanAccess,
    });
    // FR-MCP-021: one-use upload URLs, served by the MCP listener at /mcp/fu.
    const mcpFileUploads = createMcpFileUploads({
      files: fileService,
      registry: uploadTempRegistry,
      checkAccess: (req) => {
        const evaluateAddress = mcpListenerController.evaluateAddress as (input: unknown) => unknown;
        const result = asRecord(evaluateAddress({ remoteAddress: req.socket.remoteAddress ?? '', headers: req.headers }));
        return result.ok === false ? asString(result.code) ?? 'MCP_TRANSPORT_DENIED' : null;
      },
    });
    const mcpListenerController = createMcpListenerController({
      current: {
        bindMode: asString(initialMcpControlConfig.bindMode) ?? 'loopback',
        bindHost: asString(initialMcpControlConfig.bindHost) ?? asString(initialMcpControlConfig.host) ?? '127.0.0.1',
        port: mcpPort,
        externalWhitelist: stringArray(initialMcpControlConfig.externalWhitelist),
        transportSecurity: asString(initialMcpControlConfig.transportSecurity) ?? 'none',
        trustedProxies: stringArray(initialMcpControlConfig.trustedProxies),
        allowedOrigins: stringArray(initialMcpControlConfig.allowedOrigins),
        listenerStatus: 'stopped',
      },
      audit: (event) => console.info('[MCP Audit]', JSON.stringify(event)),
      bindListener: (candidate) => createMcpNodeHttpListener(asRecord(candidate), async (request) => {
        if (!mcpHandlerForListener) {
          return {
            status: 503,
            contentType: 'application/json; charset=utf-8',
            body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'MCP_LISTENER_UNAVAILABLE' } },
          };
        }
        return await mcpHandlerForListener.handleRequest(request);
      }, {
        sslConfig: config.ssl || { certPath: '', keyPath: '', caPath: '' },
        onRawRequest: (req, res) => mcpFileUploads.handle(req, res),
        onUpgrade: createPeerUpgradeHandler({
          manager: peerLinkManager,
          // FR-MCP-016 AC-5: a plain-HTTP listener takes links from loopback only.
          // @req SEC-MSG-004 AC-2: the allow list is judged here too, so a refused address takes none of the places before a hello.
          isAllowed: (req) => peerUpgradeAllowed(asString(asRecord(candidate).transportSecurity) ?? 'none', req.socket.remoteAddress ?? '')
            && mcpAddressDenial({ remoteAddress: req.socket.remoteAddress, headers: req.headers }) === null,
        }),
      }),
      closeListener: (handle) => closeMcpNodeHttpListener(handle),
      isCredentialRevoked: agentTokenStore.isRevoked,
      resolveSession: (sessionKey) => workspaceService.getMcpSessionByKey(sessionKey),
      resolveFixedAccessKeyActor: (token) => mcpFixedAccessKeyVault.verify(token)
        ? { type: 'mcp-fixed-access-key', scopes: getFixedMcpAccessKeyScopes() }
        : undefined,
    });
    mcpAgentLifecycleService = createMcpAgentLifecycleService({
      now: () => new Date().toISOString(),
      mcpUrl: `http://127.0.0.1:${mcpPort}/mcp`,
      profiles: {
        getProfile: (profileId: string) => {
          const getProfile = agentProfileService.getProfile as ((id: string) => unknown) | undefined;
          return getProfile?.(profileId);
        },
      },
      workspace: {
        preallocateMcpSession: (request) => workspaceService.preallocateMcpSession(request),
        addTabWithLaunchContext: (request) => workspaceService.addTabWithLaunchContext(request),
        deleteTab: (request) => workspaceService.deleteMcpSession(request),
        broadcast: (event) => {
          const record = asRecord(event);
          const wsRouter = app.get('wsRouter') as WsRouter | undefined;
          wsRouter?.broadcastAll(asString(record.type) ?? 'tab:removed', record);
        },
      },
      inputGateway: createMcpAgentInputGateway(),
      // @req FR-MCP-003 AC-6
      agents: sessionAgents.kickoffPort((sessionKey) => workspaceService.getState().tabs.find((tab) => tab.sessionKey === sessionKey)),
      exclusive: mcpSessionExclusive,
      tokenStore: agentTokenStore,
      claimCodeStore: {
        create: createMcpClaimCode,
      },
      registry: {
        update: (request) => workspaceService.updateMcpAgentStatus(request),
        getSession: (sessionKey: string) => workspaceService.getMcpSessionByKey(sessionKey),
      },
      scheduleClose: (request) => {
        const job = asRecord(request);
        const delayMs = Math.min(1000, Math.max(250, Number(job.delayMs ?? 500)));
        setTimeout(() => {
          const closeSession = mcpAgentLifecycleService.closeSession as ((payload: unknown) => Promise<unknown>) | undefined;
          // SEC-MEM-003 AC-8: the session may have become the lead since close_self answered.
          closeUnlessLead(String(job.sessionKey), () => (memoryFeature?.ok ? memoryFeature.leadSessionKey() : null), () => void closeSession?.({
            actor: { type: 'system', scopes: ['mcp:session.close'] },
            sessionKey: job.sessionKey,
            confirmClose: true,
            expectedSessionKey: job.sessionKey,
            confirmationNonce: 'deferred-close-self',
          }));
        }, delayMs).unref?.();
        return { ok: true, delayMs };
      },
      audit: (event) => console.info('[MCP Agent Audit]', JSON.stringify(event)),
      recordCleanupEvidence: (event) => console.info('[MCP Agent Cleanup]', JSON.stringify(event)),
    });
    mcpKickoffIsOver = mcpAgentLifecycleService.kickoffIsOver as typeof mcpKickoffIsOver;
    // FR-MCP-028: sampled only while buildergate.system.stats is being asked for.
    const systemStatsSampler = createSystemStatsSampler(createOsSystemStatsDeps(() => {
      const sessions = workspaceService.listMcpSessions(undefined, true);
      return { total: sessions.length, agents: sessions.filter((session) => session.agentKind !== 'terminal').length };
    }));
    process.once('exit', () => systemStatsSampler.stop());
    const mcpToolService = createMcpToolService({
      systemStats: systemStatsSampler,
      // FR-MCP-032
      usage: { snapshot: (input) => usageLimitsService.agentSnapshot(input) },
      // FR-MCP-010: tell MCP clients about the user's agent launch aliases.
      getAgentAliases: () => {
        const all = agentAliasService?.getAll();
        return all ? { claude: all.claude.aliases, codex: all.codex.aliases } : undefined;
      },
      now: () => new Date().toISOString(),
      audit: (event) => console.info('[MCP Tool Audit]', JSON.stringify(event)),
      log: (event) => console.info('[MCP]', JSON.stringify(event)),
      claimCodes: mcpClaimCodes,
      resolveClaimSession: (sessionKey) => workspaceService.getMcpSessionByKey(sessionKey),
      tokenStore: agentTokenStore,
      listSessions: (actorSessionKey, includeSelf) => workspaceService.listMcpSessions(actorSessionKey, includeSelf),
      searchSessions: (actorSessionKey, query, includeSelf) => workspaceService.searchMcpSessions(actorSessionKey, query, includeSelf),
      setSessionAlias: (targetSessionKey, alias, actorSessionKey) => workspaceService.setMcpSessionAlias(targetSessionKey, alias, actorSessionKey),
      deliverMessage: createMcpGatewayDelivery(),
      peerLinks: peerLinkManager,
      fileUploads: mcpFileUploads,
      // FR-MCP-021 AC-2: the listener's own address, for a call without a request address.
      mcpOrigin: () => {
        const status = asRecord((mcpListenerController.getStatus as () => unknown)());
        const host = asString(status.bindHost) ?? '127.0.0.1';
        const shown = host === '0.0.0.0' || host === '::' ? os.hostname() : host;
        // Behind a trusted TLS proxy the listener itself is plain HTTP.
        const scheme = asString(status.transportSecurity) === 'direct_tls' ? 'https' : 'http';
        return `${scheme}://${shown}:${String(status.port ?? '')}`;
      },
      agentLifecycle: mcpAgentLifecycleService,
      // FR-LOOP-007: buildergate.loop.* go through the same loop service as the window and REST.
      loopControl: loopService,
      // FR-TODO-005: buildergate.todo.* go through the same list as the panel.
      todoControl: todoService,
      // FR-TGS-005: buildergate.telegram.send, for the sessions the user allowed.
      telegramControl: telegramSessionChat,
      // IR-DEC-002: buildergate.decision.* go through DecisionService; off while decisions.db cannot be opened.
      decisionControl: {
        service: () => (decisionFeature?.ok ? decisionFeature.service : undefined),
        webOrigin: () => decisionWebOrigin.origin(),
        openClients: () => connectedScreenCount(app.get('wsRouter') as WsRouter | undefined),
        // IR-DEC-007 AC-5: buildergate.decision.export writes into the folder of the calling session, behind the write check of open_html.
        exportWriter: createDecisionExportWriter({
          resolveTarget: async (sessionKey, relativePath) => {
            const sessionId = workspaceService.getState().tabs.find((entry) => entry.sessionKey === sessionKey)?.sessionId;
            return sessionId ? (await fileService.inspectPath(sessionId, relativePath)).path : undefined;
          },
          mkdir: (dir) => mkdir(dir, { recursive: true }),
          writeFile: (file, text) => writeFile(file, text, 'utf8'),
        }),
      },
      // FR-MSG-007: buildergate.room.* for session agents.
      roomControl: messengerRooms,
      // #287: buildergate.memory.* and buildergate.roles.*; SEC-MEM-003 guards the lead's tab.
      memoryControl: memoryFeature?.ok ? memoryFeature.memoryControl : undefined,
      // FR-MEM-023 AC-2 AC-3: read on every request, so a saved switch applies at once.
      memoryEnabled: memoryEnabledSetting,
      leadSessionKey: () => (memoryFeature?.ok ? memoryFeature.leadSessionKey() : null),
      // @req FR-SBOARD-020 AC-1 AC-2
      handedOver: ({ from, ...handoff }) => {
        if (!sessionBoardFeature.ok) return;
        const tab = workspaceService.getState().tabs.find((entry) => entry.sessionKey === from.key);
        sessionBoardFeature.handedOver({ ...handoff, from: { ...from, name: tab?.name ?? from.name } });
      },
      // FR-MCP-031: message.send with to: "lead" | "coordinator".
      findRoleRecipient: memoryFeature?.ok ? memoryFeature.findRoleRecipient : undefined,
      // FR-SBOARD-006..FR-SBOARD-011: reports, inbox, progress, missions and the board.
      sessionBoard: openAgentDesk,
      workspaceControl: createWorkspaceServiceMcpControl({
        workspaceService,
        sessionManager,
        // FR-MCP-012: read through the module binding, which is assigned during start-up.
        fileService: {
          inspectPath: (sessionId, filePath) => fileService.inspectPath(sessionId, filePath),
          inspectReadablePath: (sessionId, filePath) => fileService.inspectReadablePath(sessionId, filePath),
          writeFileCreatingDirectories: (sessionId, filePath, content) => fileService.writeFileCreatingDirectories(sessionId, filePath, content),
        },
        broadcast: (event, data) => (app.get('wsRouter') as WsRouter | undefined)?.broadcastAll(event, data),
        deliver: createMcpGatewayDelivery(),
        submitEnterDelay: currentSubmitEnterDelay,
      }),
      listener: () => {
        const getStatus = mcpListenerController.getStatus;
        return typeof getStatus === 'function' ? getStatus({}) : {};
      },
    });
    mcpToolServiceForStatus = mcpToolService;
    const webhookRateLimits = new Map<string, { windowStartedAt: number; count: number }>();
    const mcpControlSecurityConfig: StringRecord = {
      enabled: initialMcpControlConfig.enabled !== false,
      bindMode: asString(initialMcpControlConfig.bindMode) ?? 'loopback',
      bindHost: asString(initialMcpControlConfig.bindHost) ?? asString(initialMcpControlConfig.host) ?? '127.0.0.1',
      port: mcpPort,
      externalWhitelist: stringArray(initialMcpControlConfig.externalWhitelist),
      transportSecurity: asString(initialMcpControlConfig.transportSecurity) ?? 'none',
      trustedProxies: stringArray(initialMcpControlConfig.trustedProxies),
      allowedOrigins: stringArray(initialMcpControlConfig.allowedOrigins),
      fixedAccessKeyHash: asString(initialMcpControlConfig.fixedAccessKeyHash),
      fixedAccessKeyEncrypted: asString(initialMcpControlConfig.fixedAccessKeyEncrypted),
    };
    const webhookRecordStore = createWebhookRecordFileStore();
    const existingWebhookRecords = typeof webhookRecordStore.loadRecords === 'function'
      ? await (webhookRecordStore.loadRecords as () => Promise<StringRecord[]>)()
      : [];
    webhookInvocationService = createWebhookInvocationService({
      now: () => new Date().toISOString(),
      webhookRecords: existingWebhookRecords,
      webhookRateLimit: initialMcpControlConfig.webhookRateLimit,
      persistWebhookRecords: async (records) => {
        const saveRecords = webhookRecordStore.saveRecords as ((payload: unknown) => Promise<unknown>) | undefined;
        await saveRecords?.(records);
      },
      securityConfig: mcpControlSecurityConfig,
      defaultProfile: Object.keys(asRecord(existingAgentProfiles[0])).length > 0
        ? asRecord(existingAgentProfiles[0])
        : { id: 'codex-env', enabled: true },
      audit: (event) => console.info('[MCP Webhook Audit]', JSON.stringify(event)),
      accessLog: (event) => console.info('[MCP Webhook Access]', JSON.stringify(event)),
      recordAssignment: (assignment) => console.info('[MCP Webhook Assignment]', JSON.stringify(assignment)),
      searchSessions: (request) => {
        const input = asRecord(request);
        return workspaceService.searchMcpSessions(undefined, asString(input.query) ?? '', input.includeSelf !== false);
      },
      openAgent: (request) => {
        const openAgent = mcpAgentLifecycleService.openAgent as ((payload: unknown) => Promise<unknown>) | undefined;
        return openAgent?.({
          ...asRecord(request),
          actor: { type: 'webhook', sessionKey: '0', scopes: ['mcp:session.open'] },
          leaderSessionKey: '0',
        }) ?? { ok: false, code: 'AGENT_PROFILE_NOT_FOUND' };
      },
      deliverMessage: (request) => createMcpGatewayDelivery()(asRecord(request)),
      bracketedPaste: (sessionKey) => sessionManager.getBracketedPasteMode(mcpCurrentSessionId(sessionKey)),
      checkRateLimit: (request) => {
        const input = asRecord(request);
        const keyId = asString(input.keyId) ?? 'unknown';
        const ip = asString(input.effectiveClientIp) ?? '0.0.0.0';
        const windowSeconds = Math.max(1, Number(input.windowSeconds ?? 60));
        const burstLimit = Math.max(1, Number(input.burstLimit ?? 10));
        const bucketKey = `${keyId}:${ip}`;
        const now = Date.now();
        const bucket = webhookRateLimits.get(bucketKey);
        if (!bucket || now - bucket.windowStartedAt > windowSeconds * 1000) {
          webhookRateLimits.set(bucketKey, { windowStartedAt: now, count: 1 });
          return { ok: true };
        }
        bucket.count += 1;
        return bucket.count > burstLimit ? { ok: false, code: 'WEBHOOK_RATE_LIMITED' } : { ok: true };
      },
    });
    mcpControlService = createMcpControlService({
      now: () => new Date().toISOString(),
      config: {
        enabled: initialMcpControlConfig.enabled !== false,
        bindMode: asString(initialMcpControlConfig.bindMode) ?? 'loopback',
        host: asString(initialMcpControlConfig.host) ?? asString(initialMcpControlConfig.bindHost) ?? '127.0.0.1',
        port: mcpPort,
        transportSecurity: asString(initialMcpControlConfig.transportSecurity) ?? 'none',
        trustedProxies: stringArray(initialMcpControlConfig.trustedProxies),
        externalWhitelist: stringArray(initialMcpControlConfig.externalWhitelist),
        allowedOrigins: stringArray(initialMcpControlConfig.allowedOrigins),
        fixedAccessKeyConfigured: mcpFixedAccessKeyVault.configured(),
        status: initialMcpControlConfig.enabled === false ? 'stopped' : 'listening',
        lastError: null,
        lastRebindResult: null,
        submitEnterDelayMs: initialMcpControlConfig.submitEnterDelayMs,
        submitEnterDelayPerKbMs: initialMcpControlConfig.submitEnterDelayPerKbMs,
      },
      mutateConfig: async (request) => {
        const input = asRecord(request);
        const nextSecurityConfig = mergeMcpControlSecurityConfig(mcpControlSecurityConfig, input, {
          bindHost: '127.0.0.1',
          port: mcpPort,
        });
        const nextPort = Number(nextSecurityConfig.port ?? mcpPort);
        const validation = asRecord(validateMcpSecurityConfig(
          nextSecurityConfig as Parameters<typeof validateMcpSecurityConfig>[0],
          { activeConfig: mcpControlSecurityConfig },
        ));
        if (validation.ok === false) {
          return validation;
        }
        if (input.enabled === false) {
          Object.assign(mcpControlSecurityConfig, nextSecurityConfig);
          const stop = mcpListenerController.stop as (() => Promise<unknown>) | undefined;
          const stopped = stop ? await stop() : { ok: true };
          return { ok: true, ...asRecord(stopped) };
        }
        const rebind = mcpListenerController.rebind as ((payload: unknown) => Promise<unknown>) | undefined;
        if (rebind && input.rebindRequested === true) {
          const result = await rebind({
            candidate: {
              ...nextSecurityConfig,
              port: nextPort,
            },
          });
          if (asRecord(result).ok === false) {
            return result;
          }
          Object.assign(mcpControlSecurityConfig, nextSecurityConfig);
          return result;
        }
        const updatePolicy = mcpListenerController.updatePolicy as ((payload: unknown) => unknown) | undefined;
        if (updatePolicy) {
          const result = asRecord(await updatePolicy({
            ...nextSecurityConfig,
            port: nextPort,
          }));
          if (result.ok === false) {
            return result;
          }
          Object.assign(mcpControlSecurityConfig, nextSecurityConfig);
          return result;
        }
        Object.assign(mcpControlSecurityConfig, nextSecurityConfig);
        return { ok: true };
      },
      listSessions: (request) => {
        const input = asRecord(request);
        return workspaceService.listMcpSessions(asString(input.actorSessionKey), input.includeSelf !== false);
      },
      searchSessions: (request) => {
        const input = asRecord(request);
        return workspaceService.searchMcpSessions(
          asString(input.actorSessionKey),
          asString(input.query) ?? '',
          input.includeSelf !== false,
        );
      },
      createSessionClaimCode: createMcpClaimCode,
      rotateFixedAccessKey: async () => {
        const rotated = await mcpFixedAccessKeyVault.rotate();
        if (!rotated.ok) return rotated;
        Object.assign(mcpControlSecurityConfig, rotated.fields);
        return { ok: true, accessKey: rotated.accessKey };
      },
      setAlias: (request) => {
        const input = asRecord(request);
        return workspaceService.setMcpSessionAlias(asString(input.sessionKey) ?? '', asString(input.alias) ?? '', asString(input.actorSessionKey));
      },
      updateAgentStatus: (request) => workspaceService.updateMcpAgentStatus(request),
      replyGateway: (request) => {
        const input = asRecord(request);
        const target = asRecord(input.target);
        return createMcpGatewayDelivery()({
          sessionKey: asString(target.sessionKey) ?? asString(input.sessionKey),
          prompt: asString(input.data) ?? asString(input.prompt) ?? '',
          deliveryMode: asString(asRecord(input.delivery).mode) ?? 'paste',
          actor: {
            type: 'ui',
            sessionKey: '0',
            scopes: ['mcp:message.paste', 'mcp:message.submit'],
          },
          context: { requestId: asString(input.requestId), sourceIp: 'ui' },
        });
      },
      closeLifecycle: (request) => {
        const input = asRecord(request);
        const sessionKey = asString(input.sessionKey);
        const closeSession = mcpAgentLifecycleService.closeSession as ((payload: unknown) => Promise<unknown>) | undefined;
        return closeSession?.({
          ...input,
          actor: { type: 'ui', scopes: ['mcp:session.close'] },
          sessionKey,
          expectedSessionKey: sessionKey,
          confirmClose: true,
        }) ?? { ok: false, code: 'MCP_AGENT_LIFECYCLE_UNAVAILABLE' };
      },
      mutateProfile: (request) => {
        const createProfile = agentProfileService.createProfile as ((input: unknown) => Promise<unknown>) | undefined;
        return createProfile?.(request);
      },
      updateProfile: (request) => {
        const input = asRecord(request);
        const updateProfile = agentProfileService.updateProfile as ((id: string, input: unknown) => Promise<unknown>) | undefined;
        return updateProfile?.(asString(input.id) ?? '', input);
      },
    });
    const mcpHttpHandler = createMcpHttpHandler({
      service: mcpToolService,
      listenerController: mcpListenerController,
      // FR-MCP-026: an agent started in a BuilderGate terminal acts as that terminal's session.
      resolveCallerProcess: createMcpCallerProcessResolver({ findClientPid: findClientPidFromOs, listProcesses }),
      resolveCallerSession: createMcpCallerSessionResolver({
        findClientPid: findClientPidFromOs,
        listProcesses,
        listShells: () => sessionManager.listEditorWaitSessions(),
        sessionKeyFor: (sessionId) => {
          const session = workspaceService.listMcpSessions(undefined, true)
            .find((entry) => entry.currentSessionId === sessionId || entry.sessionId === sessionId);
          return typeof session?.sessionKey === 'string' ? session.sessionKey : undefined;
        },
      }),
    }) as McpHttpHandler;
    mcpHandlerForListener = mcpHttpHandler;
    await (mcpListenerController.start as (request: unknown) => Promise<unknown>)({ enabled: mcpControlSecurityConfig.enabled !== false });
    peerToolService = mcpToolService as StringRecord;
    peerLinkManager.start();
    messengerNet.start();
    messengerRooms.startLoop();
    mcpListenerControllerInstance = mcpListenerController;
    app.set('mcpListenerController', mcpListenerController);
    app.set('mcpClaimCodes', mcpClaimCodes);

    // Periodic CWD snapshot every 30s for crash recovery
    cwdSnapshotTimer = setInterval(() => {
      workspaceService.snapshotAllCwds()
        .then(() => workspaceService.forceFlush())
        .catch(err => console.warn('[CWD Snapshot] Flush error:', err.message));
    }, 30_000);

    // ========================================================================
    // Setup Routes (after services are initialized)
    // ========================================================================
    setupRoutes();

    // ========================================================================
    // Vite Dev Server Proxy (development only)
    // ========================================================================
    let viteProxy: ReturnType<typeof httpProxy.createProxyServer> | null = null;
    if (process.env.NODE_ENV !== 'production') {
      const viteDevPort = process.env.DEV_FRONTEND_PORT || '4545';
      viteProxy = httpProxy.createProxyServer({
        target: `http://localhost:${viteDevPort}`,
        ws: true,
      });
      viteProxy.on('error', (err, _req, res) => {
        console.warn('[ViteProxy]', err.message);
        if (res && typeof res === 'object' && 'writeHead' in (res as object)) {
          const httpRes = res as ServerResponse;
          if (!httpRes.headersSent) {
            httpRes.writeHead(502);
            httpRes.end('Vite dev server unavailable');
          }
        }
      });

      // Fallback: proxy non-API requests to Vite dev server
      app.use((req, res) => {
        viteProxy!.web(req, res);
      });

      console.log(`[ViteProxy] Development proxy to http://localhost:${viteDevPort} enabled`);
    } else {
      if (!existsSync(PRODUCTION_INDEX_HTML)) {
        console.warn(`[Static] Production index not found at ${PRODUCTION_INDEX_HTML}`);
      }

      // @req PERF-BGSTAB-033 AC-1 AC-2 AC-3 AC-4
      app.use(createStaticCompression());
      app.use(createStaticFileHandler(PRODUCTION_PUBLIC_DIR));

      app.get('*', (req, res, next) => {
        if (!isHtmlNavigationRequest(req)) {
          return next();
        }

        res.sendFile(PRODUCTION_INDEX_HTML, (error) => {
          if (!error) return;
          // OPS-BGSTAB-023: say the web files are missing instead of a bare "Not Found".
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !res.headersSent) {
            console.warn(`[Static] Production index not found at ${PRODUCTION_INDEX_HTML}`);
            res.status(503).type('html').send(
              renderMissingWebRootPage(PRODUCTION_INDEX_HTML, isLocalRequest(req)),
            );
            return;
          }
          next(error);
        });
      });

      console.log(`[Static] Production assets served from ${PRODUCTION_PUBLIC_DIR}`);
    }

    // ========================================================================
    // Initialize SSL Service (Phase 1)
    // ========================================================================
    const sslConfig = config.ssl || { certPath: '', keyPath: '', caPath: '' };
    const sslService = new SSLService(sslConfig);

    // Load or generate SSL certificates
    const credentials = await sslService.loadCertificates();
    serverCertificateFingerprint = normalizeFingerprint(new crypto.X509Certificate(credentials.cert).fingerprint256) ?? '';
    // FR-MSG-014 AC-2: LAN receiving comes back on after a restart when it was on.
    void messengerLanRef?.startFromSaved().then((result) => {
      if (!result.ok) console.warn('[Messenger] LAN receiving could not start:', result.code, result.port ?? '');
    });
    const tlsOptions = sslService.getTLSOptions(credentials);

    // Create HTTPS server
    const httpsServer = https.createServer(tlsOptions, app);
    tunnelEntrance = createTunnelEntrance(httpsServer);
    httpsServer.keepAliveTimeout = 120000;
    httpsServer.headersTimeout = 125000;
    // FR-FEX-023: an upload body may take longer than Node's default 5-minute requestTimeout (a 2 GiB
    // file on a slow link), and that timeout has no per-route exception. It is off here and
    // createRequestBodyDeadline (the first middleware) restores the 300 s body deadline for every
    // other request and gives the upload PUT a 60 s idle timeout. headersTimeout still bounds the
    // request head.
    httpsServer.requestTimeout = 0;

    // Initialize WebSocket Router (Step 8)
    const runtimeValues = runtimeConfigStore.getEditableValues();
    const configuredWsTransportMode = runtimeConfigStore
      .getPublicRuntimeConfig(inputReliabilityMode)
      .wsTransportMode;
    const wsRouter = new WsRouter(authService, sessionManager, {
      resourceLimits: runtimeValues.resourceLimits,
      stabilityModes: runtimeValues.stabilityModes,
      realtime: { terminalWireFormat: config.realtime?.terminalWireFormat ?? getDefaultTerminalWireFormat() },
      binaryNegotiationTransportMode: configuredWsTransportMode,
      terminalResourcePolicyAuthority: terminalResourcePolicyRuntimeAuthority,
    });
    // PERF-BGSTAB-010 AC-3: validate the fair-delivery artifact before clients connect.
    const fairDeliveryWarmup = wsRouter.warmFairDeliveryArtifactValidation();
    if (!fairDeliveryWarmup.accepted) {
      console.warn('[WS] fair-delivery artifact not accepted at boot', { reason: fairDeliveryWarmup.reason });
    }
    sessionManager.setWsRouter(wsRouter);
    // FR-ARCH-014: tell the browser when a session waits on a GUI editor on this desktop.
    const editorWaitMonitor = new EditorWaitMonitor({
      listSessions: () => sessionManager.listEditorWaitSessions(),
      listProcesses: sessionFront.listProcesses,
      onChange: (sessionId, editor) => sessionManager.broadcastWs(sessionId, 'session:editor-wait', { editor }),
    });
    sessionManager.attachEditorWaitMonitor(editorWaitMonitor);
    // Later lines may go to the program in front, so the first one is noted when it is typed.
    sessionManager.onCommandSubmitted(({ sessionId, command }) => { sessionAgents.commandLine(sessionId, command); });
    // What a person enters may end the agent as well, for example /exit.
    onUserEnter(sessionManager, (sessionId) => sessionFront.typed(sessionId));
    editorWaitMonitor.start();
    terminalAuthorityIntegration = attachProductionTerminalAuthority({
      sessionManager,
      wsRouter,
      transportMode: configuredWsTransportMode === 'split' ? 'split' : 'unified',
      // PERF-BGSTAB-021: off unless the config file turns it on.
      shadowComparison: config.terminalAuthority?.shadowComparison ?? false,
    });
    if (config.terminalAuthority?.shadowComparison) {
      console.log('[TerminalAuthority] shadow comparison enabled (terminalAuthority.shadowComparison)');
    }
    app.set('terminalAuthorityIntegration', terminalAuthorityIntegration);
    const terminalAuthorityDebugRuntime = createProductionTerminalAuthorityDebugRuntime({
      sessionManager,
      authority: terminalAuthorityIntegration,
      router: wsRouter,
    });
    const terminalAuthorityDebugService = createTerminalAuthorityDebugService({
      authority: terminalAuthorityIntegration,
      router: wsRouter,
      runtime: terminalAuthorityDebugRuntime,
    });
    app.set(
      'terminalAuthorityDebugService',
      createTerminalAuthorityDebugHandlers(terminalAuthorityDebugService),
    );
    workspaceService.onTabUpdated((event) => {
      wsRouter.broadcastAll('tab:updated', {
        id: event.tab.id,
        workspaceId: event.tab.workspaceId,
        changes: event.changes,
      });
      // FR-DEC-006 AC-8: the one tab listener; an agent that stopped waiting on input gets its held decisions now.
      const readyKey = sessionKeyReadyAfter(event);
      if (readyKey && decisionFeature?.ok) decisionFeature.service.sessionReady(readyKey);
      if (readyKey) telegramSessionChat?.sessionReady(readyKey);
      if (sessionBoardFeature?.ok) sessionBoardFeature.tabChanged(event.tab.sessionKey, event.changes);
    });
    // Make wsRouter accessible to workspace routes via Express app
    app.set('wsRouter', wsRouter);

    // Upgrade event dispatcher: /ws → WsRouter, others → Vite (dev only)
    const devProxy = viteProxy;
    httpsServer.on('upgrade', createUpgradeDispatcher({
      toWebSocket: (req, socket, head) => wsRouter.handleUpgrade(req, socket, head),
      ...(devProxy ? { toDevServer: (req, socket, head) => devProxy.ws(req, socket, head) } : {}),
    }));

    // Start HTTPS server
    // FR-WG-003 AC-1 AC-2: loopback only when 'tunnel only' was stored; all interfaces otherwise.
    const listenHost = httpsListenHost(readTunnelOnlySetting());
    httpsServer.listen({ port: Number(PORT), host: listenHost }, () => {
      // FR-WG-001 AC-1: bring the sidecar back up when remote access was left on.
      getRemoteAccessService().start().catch((error) => console.warn('[RemoteAccess] start failed:', error));
      // CON-BGSTAB-002 AC-5. Windows backend selection is only a thing on
      // Windows. These two lines used to print everywhere, so a Linux start
      // announced "Global Windows backend default: winpty" on a host that has no
      // winpty — Unix uses its own pseudo-terminal and node-pty goes straight to
      // it. The banner line below says what IS in use on every platform.
      if (process.platform === 'win32') {
        const powerShellBackend = config.pty.windowsPowerShellBackend ?? 'inherit';
        const effectivePowerShellBackend = powerShellBackend === 'inherit'
          ? (config.pty.useConpty ? 'conpty' : 'winpty')
          : powerShellBackend;
        console.log(`[PTY] Global Windows backend default: ${config.pty.useConpty ? 'conpty' : 'winpty'}`);
        console.log(`[PTY] Effective PowerShell backend default: ${effectivePowerShellBackend} (policy: ${powerShellBackend})`);
      }
      const twoFAStatus = (() => {
        const totpEnabled = config.twoFactor?.enabled ?? false;
        if (!totpEnabled) return 'Disabled';
        const ext = config.twoFactor?.externalOnly ? ' [externalOnly]' : '';
        return `TOTP${ext}`;
      })();
      console.log('');
      console.log('╔════════════════════════════════════════════════════════════════╗');
      console.log('║           BuilderGate Server (HTTPS)                             ║');
      console.log('╠════════════════════════════════════════════════════════════════╣');
      console.log(`║  HTTPS Server: https://localhost:${PORT}                        ║`);
      console.log(`║  Health Check: https://localhost:${PORT}/health                 ║`);
      console.log(`║  Login:        POST https://localhost:${PORT}/api/auth/login    ║`);
      console.log(`║  Global PTY:   ${describeGlobalPtyBackend(process.platform, config.pty.useConpty).padEnd(38)}║`);
      console.log('║  TLS Version:  1.2 - 1.3                                       ║');
      console.log('║  Auth:         JWT (HS256)                                     ║');
      console.log(`║  2FA:          ${twoFAStatus.padEnd(30)}     ║`);
      console.log('╚════════════════════════════════════════════════════════════════╝');
      console.log('');
    });

    // Create HTTP redirect server (optional)
    const httpApp = express();
    httpApp.use((req, res) => {
      const host = req.headers.host?.split(':')[0] || 'localhost';
      res.redirect(301, `https://${host}:${PORT}${req.url}`);
    });

    const httpServer = http.createServer(httpApp);
    httpServer.listen({ port: HTTP_PORT, host: listenHost }, () => {
      console.log(`[HTTP] Redirect server running on http://localhost:${HTTP_PORT}`);
      console.log(`[HTTP] All requests redirected to HTTPS`);
    });

    // OBS-BGSTAB-012 AC-1 AC-8: a windowed event loop delay of its own, drained with each status line,
    // sampled only while diagnostics.inputLatencyLog is on.
    serverInputLatencyTelemetry.setEnabled(inputLatencyLogSetting());
    terminalObservabilityTimer = setInterval(() => {
      const sessionStats = sessionManager.getObservabilitySnapshot();
      const wsStats = wsRouter.getObservabilitySnapshot();
      // @req OBS-BGSTAB-013 AC-1 AC-2
      console.log('[TerminalObs]', formatTerminalObsStatus({ sessions: sessionStats, ws: wsStats }, inputLatencyLogSetting()));
      // OBS-BGSTAB-012 AC-1 AC-2 AC-3 AC-8 AC-9: no line while the log is off or the window had no input.
      serverInputLatencyTelemetry.observeReplayEvents(wsStats.recentReplayEvents);
      const inputLatencyLine = serverInputLatencyTelemetry.takeLogLine();
      if (inputLatencyLine) console.log(inputLatencyLine);
    }, 60_000);
    terminalObservabilityTimer.unref();

    // Check certificate expiry
    const expiryInfo = sslService.checkCertExpiry();
    if (expiryInfo.isExpiringSoon) {
      console.warn('');
      console.warn('⚠️  WARNING: SSL certificate expires in', expiryInfo.daysRemaining, 'days');
      console.warn('   Expiry date:', expiryInfo.expiresAt.toISOString());
      console.warn('');
    }

  } catch (error) {
    console.error('[Fatal] Failed to start server:', error);
    process.exit(1);
  }
}

// FR-WG-001: process-wide remote access service; its sidecar dies with this process (stdin EOF + exit hook).
function getRemoteAccessService() {
  return getDefaultRemoteAccessService({
    cipher: cryptoService,
    // SEC-BGSTAB-009 AC-1: never PORT, where the tunnel would look like a browser on this computer.
    proxyPort: () => tunnelEntrance?.port() ?? Promise.reject(new Error('The HTTPS server is not up yet')),
  });
}

// Graceful shutdown — stop CWD watchers, snapshot CWDs, flush state
function setupGracefulShutdown(): void {
  let shutdownInProgress = false;
  const shutdown = async (signal: string) => {
    if (shutdownInProgress) {
      return;
    }
    shutdownInProgress = true;
    peerLinkManagerRef?.stop();
    messengerRoomsRef?.stop();
    void messengerLanRef?.stop();
    console.log(`[Shutdown] ${signal} received, saving session CWDs...`);
    try {
      const result = await performServerGracefulShutdown(signal);
      console.log('[Shutdown] Workspace state + CWDs saved');
      console.log(
        '[Shutdown] Session cleanup '
        + `attempted=${result.sessionCleanupAttempted} `
        + `completed=${result.sessionCleanupCompleted} `
        + `degraded=${result.sessionCleanupDegraded} `
        + `skippedUnverified=${result.sessionCleanupSkippedUnverified} `
        + `remainingVerifiedDescendants=${result.remainingVerifiedDescendants}`,
      );
    } catch (err) {
      console.error('[Shutdown] Failed to save workspace state:', err);
      process.exit(1);
      return;
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// Start the server
setupFatalErrorLogging();
startServer().then(() => setupGracefulShutdown());
