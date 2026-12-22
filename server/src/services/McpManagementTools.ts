// FR-MCP-007, FR-MCP-008: MCP tools that list, create, rename and delete workspaces, and list,
// create and delete terminals (workspace tabs) and run commands in them. The tools talk to an
// injected McpWorkspaceControl; index.ts backs it with WorkspaceService, the MCP input gateway
// and the WebSocket broadcasts the REST routes already send. Scopes: SEC-MCP-004.
import { MCP_MISSION_PROPERTIES, readMission, storeMission } from './McpBoardTools.js';
import type { Handoff } from './sessionBoard/handoffLog.js';
import { leadProtected } from './roles/RoleRegistry.js';
import type { AgentDesk } from './sessionBoard/agentDesk.js';

type Rec = Record<string, unknown>;

export interface McpWorkspaceView {
  id: string;
  name: string;
  sortOrder: number;
  activeTabId: string | null;
}

export interface McpTerminalView {
  id: string;
  workspaceId: string;
  sessionId: string;
  sessionKey: string | null;
  name: string;
  shellType: string;
  lifecycleState: string;
  cwd: string | null;
}

export interface McpWorkspaceControl {
  listWorkspaces(): McpWorkspaceView[];
  listTerminals(): McpTerminalView[];
  createWorkspace(name?: string): Promise<McpWorkspaceView>;
  renameWorkspace(id: string, name: string): Promise<McpWorkspaceView>;
  deleteWorkspace(id: string): Promise<void>;
  createTerminal(workspaceId: string, options: { name?: string; shell?: string; cwd?: string }): Promise<McpTerminalView>;
  deleteTerminal(workspaceId: string, terminalId: string): Promise<void>;
  /** Submits `command` (with Enter) through the MCP input gateway. */
  execTerminal(terminal: McpTerminalView, command: string, actor: Rec): Promise<Rec>;
  readTerminalText(sessionId: string, maxLines: number): string | null;
  /**
   * FR-MCP-012 AC-5: resolves `filePath` against the session's current working directory with the
   * file API's rules, throwing PATH_TRAVERSAL / PATH_BLOCKED, and says whether it is there.
   * SEC-FOP-002 AC-10: `open` (an existing file) follows the read rules and so reaches the other
   * worktrees of the session folder's repository; `write` (content to save) stays in the session folder.
   */
  inspectEditorFile(sessionId: string, filePath: string, purpose: 'open' | 'write'): Promise<McpEditorFileInfo>;
  /** FR-MCP-012 AC-2: writes `content` (creating parent directories) and returns the absolute path. */
  writeEditorFile(sessionId: string, filePath: string, content: string): Promise<string>;
  /** FR-MCP-012 AC-7: tells every browser to open the file in the workspace's editor window. */
  openEditor(request: McpEditorOpenRequest): void;
}

export interface McpEditorFileInfo {
  path: string;
  exists: boolean;
  isFile: boolean;
}

export type McpEditorKind = 'markdown' | 'code' | 'image' | 'html';

/** FR-MCP-013: how an HTML file opens. */
export type McpHtmlView = 'rendered' | 'source';

export interface McpEditorOpenRequest {
  workspaceId: string;
  terminalId: string;
  filePath: string;
  kind: McpEditorKind;
  /** FR-MCP-013 AC-1: only for kind html. */
  view?: McpHtmlView;
}

export interface McpManagementDeps {
  workspaceControl?: McpWorkspaceControl;
  /** SEC-MEM-003: the lead's sessionKey; its tab and the workspace holding it cannot be closed over MCP. */
  leadSessionKey?: () => string | null;
  /** FR-SBOARD-009: where the mission of a new terminal goes. */
  sessionBoard?: AgentDesk;
  /** FR-SBOARD-020: told when a session opened a tab. */
  handedOver?: (handoff: Handoff) => void;
  sleep?: (ms: number) => Promise<void>;
  /** ISO time; names the file open_markdown saves text to (FR-MCP-012 AC-2). */
  now?: () => string;
}

export const MCP_MANAGEMENT_TOOL_NAMES = [
  'buildergate.workspace.list',
  'buildergate.workspace.create',
  'buildergate.workspace.rename',
  'buildergate.workspace.delete',
  'buildergate.terminal.list',
  'buildergate.terminal.create',
  'buildergate.terminal.delete',
  'buildergate.terminal.exec',
  'buildergate.terminal.read',
  'buildergate.editor.open_markdown',
  'buildergate.editor.open_code',
  'buildergate.editor.open_image',
  'buildergate.editor.open_html',
] as const;

export type McpManagementToolName = typeof MCP_MANAGEMENT_TOOL_NAMES[number];

const EXEC_MAX_WAIT_MS = 30_000;
const EXEC_DEFAULT_LINES = 40;
const EXEC_MAX_LINES = 200;

const workspaceRef = {
  workspaceId: { type: 'string', description: 'Workspace id. Use this or workspaceName.' },
  workspaceName: { type: 'string', description: 'Workspace name. Use this or workspaceId.' },
};
const terminalRef = {
  terminalId: { type: 'string', description: 'Terminal (tab) id. Use this, or terminalName with a workspace.' },
  terminalName: { type: 'string', description: 'Terminal name inside the given workspace.' },
};
// FR-MCP-012
const editorTarget = {
  workspaceId: workspaceRef.workspaceId,
  workspaceName: workspaceRef.workspaceName,
  terminalId: { type: 'string', description: 'Terminal (tab) whose working directory the file is in. A session agent may leave the terminal out to mean its own.' },
  terminalName: terminalRef.terminalName,
};
const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown']);
// The extensions the editor opens in the image viewer (frontend/src/editor/editorMode.ts).
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', '.svg']);
const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const HTML_VIEWS: readonly McpHtmlView[] = ['rendered', 'source'];
const MCP_DOCS_DIR = '.buildergate/mcp-docs';

export const MCP_MANAGEMENT_TOOL_SCHEMAS: Record<McpManagementToolName, Rec> = {
  'buildergate.workspace.list': { type: 'object', properties: {}, additionalProperties: false },
  'buildergate.workspace.create': {
    type: 'object',
    properties: { name: { type: 'string', description: 'Workspace name (1-32 characters). Optional.' } },
    additionalProperties: false,
  },
  'buildergate.workspace.rename': {
    type: 'object',
    properties: { ...workspaceRef, name: { type: 'string', description: 'New name (1-32 characters).' } },
    required: ['name'],
    additionalProperties: false,
  },
  'buildergate.workspace.delete': {
    type: 'object',
    properties: { ...workspaceRef, confirm: { type: 'boolean', description: 'Must be true. Deleting closes every terminal in the workspace.' } },
    required: ['confirm'],
    additionalProperties: false,
  },
  'buildergate.terminal.list': {
    type: 'object',
    properties: { ...workspaceRef },
    additionalProperties: false,
  },
  'buildergate.terminal.create': {
    type: 'object',
    properties: {
      ...workspaceRef,
      name: { type: 'string', description: 'Terminal name. Optional.' },
      shell: { type: 'string', enum: ['auto', 'powershell', 'wsl', 'bash', 'zsh', 'sh', 'cmd'] },
      cwd: { type: 'string', description: 'Starting directory. Optional.' },
      ...MCP_MISSION_PROPERTIES,
    },
    additionalProperties: false,
  },
  'buildergate.terminal.delete': {
    type: 'object',
    properties: { ...workspaceRef, ...terminalRef, confirm: { type: 'boolean', description: 'Must be true.' } },
    required: ['confirm'],
    additionalProperties: false,
  },
  'buildergate.terminal.exec': {
    type: 'object',
    properties: {
      ...workspaceRef,
      ...terminalRef,
      command: { type: 'string', description: 'Command line to type and submit with Enter.' },
      waitMs: { type: 'integer', minimum: 0, maximum: EXEC_MAX_WAIT_MS, description: 'Wait this long, then return the screen text. 0 (default) returns at once without output.' },
      outputLines: { type: 'integer', minimum: 1, maximum: EXEC_MAX_LINES, description: `Screen lines to return after the wait (default ${EXEC_DEFAULT_LINES}).` },
    },
    required: ['command'],
    additionalProperties: false,
  },
  // FR-MCP-009
  'buildergate.terminal.read': {
    type: 'object',
    properties: {
      ...workspaceRef,
      ...terminalRef,
      lines: { type: 'integer', minimum: 1, maximum: EXEC_MAX_LINES, description: `Last lines of the terminal text to return (default ${EXEC_DEFAULT_LINES}).` },
    },
    additionalProperties: false,
  },
  // FR-MCP-012
  'buildergate.editor.open_markdown': {
    type: 'object',
    properties: {
      ...editorTarget,
      filePath: { type: 'string', description: 'A .md or .markdown file, absolute or relative to the terminal\'s working directory. Without content it must exist.' },
      content: { type: 'string', description: 'Markdown text to save and open. Saved to filePath, or without filePath to a new file under .buildergate/mcp-docs/.' },
      title: { type: 'string', description: 'With content and no filePath: added to the new file name.' },
      overwrite: { type: 'boolean', description: 'With content and filePath: replace an existing file. Default false.' },
    },
    additionalProperties: false,
  },
  'buildergate.editor.open_code': {
    type: 'object',
    properties: {
      ...editorTarget,
      filePath: { type: 'string', description: 'A saved file, absolute or relative to the terminal\'s working directory.' },
    },
    required: ['filePath'],
    additionalProperties: false,
  },
  'buildergate.editor.open_image': {
    type: 'object',
    properties: {
      ...editorTarget,
      filePath: { type: 'string', description: 'A saved image (png, jpg, jpeg, gif, webp, bmp, ico, avif, svg), absolute or relative to the terminal\'s working directory.' },
    },
    required: ['filePath'],
    additionalProperties: false,
  },
  // FR-MCP-013
  'buildergate.editor.open_html': {
    type: 'object',
    properties: {
      ...editorTarget,
      filePath: { type: 'string', description: 'A .html or .htm file, absolute or relative to the terminal\'s working directory. Without html it must exist.' },
      html: { type: 'string', description: 'HTML text to save and open. Saved to filePath, or without filePath to a new file under .buildergate/mcp-docs/. Relative URLs in it resolve against that file\'s folder.' },
      title: { type: 'string', description: 'With html and no filePath: added to the new file name.' },
      overwrite: { type: 'boolean', description: 'With html and filePath: replace an existing file. Default false.' },
      view: { type: 'string', enum: ['rendered', 'source'], description: 'Show the rendered page (default) or the HTML source.' },
    },
    additionalProperties: false,
  },
};

export const MCP_MANAGEMENT_TOOL_DESCRIPTIONS: Record<McpManagementToolName, string> = {
  'buildergate.workspace.list': 'List BuilderGate workspaces with their terminal counts, of this server and every connected linked server (see each item server).',
  'buildergate.workspace.create': 'Create a workspace.',
  'buildergate.workspace.rename': 'Rename a workspace given by workspaceId or workspaceName.',
  'buildergate.workspace.delete': 'Delete a workspace and close its terminals. Requires confirm: true.',
  'buildergate.terminal.list': 'List terminal sessions of this server and every connected linked server (see each item server), optionally only those of one workspace (workspaceId or workspaceName).',
  'buildergate.terminal.create': 'Open a terminal session in a workspace given by workspaceId or workspaceName. '
    + 'project, duty and goal are stored on the session board with you as its supervisor, not typed.',
  'buildergate.terminal.delete': 'Close a terminal given by terminalId, or by terminalName within a workspace. Requires confirm: true.',
  'buildergate.terminal.exec': 'Run a command in a terminal and optionally return its screen text after waitMs.',
  'buildergate.terminal.read': 'Return the last lines of a terminal\'s text (screen and scrollback) without sending it any input.',
  'buildergate.editor.open_markdown': 'Open a markdown file in the BuilderGate editor window, or save the given markdown text to a file and open it.',
  'buildergate.editor.open_code': 'Open a saved source or text file in the BuilderGate editor window.',
  'buildergate.editor.open_image': 'Open a saved image file in the BuilderGate image viewer.',
  'buildergate.editor.open_html': 'Open an HTML file in the BuilderGate editor window as a rendered page (sandboxed) or as source, or save the given HTML text to a file and open it.',
};

const REQUIRED_SCOPE: Record<McpManagementToolName, string> = {
  'buildergate.workspace.list': 'mcp:workspaces.read',
  'buildergate.workspace.create': 'mcp:workspaces.write',
  'buildergate.workspace.rename': 'mcp:workspaces.write',
  'buildergate.workspace.delete': 'mcp:workspaces.write',
  'buildergate.terminal.list': 'mcp:terminals.read',
  'buildergate.terminal.create': 'mcp:terminals.write',
  'buildergate.terminal.delete': 'mcp:terminals.write',
  'buildergate.terminal.exec': 'mcp:terminals.exec',
  // FR-MCP-009 AC-3: the screen is what exec with waitMs already returns, so it needs the same
  // scope; session actors do not hold it and cannot read other sessions' screens.
  'buildergate.terminal.read': 'mcp:terminals.exec',
  // FR-MCP-012 AC-6
  'buildergate.editor.open_markdown': 'mcp:editor.open',
  'buildergate.editor.open_code': 'mcp:editor.open',
  'buildergate.editor.open_image': 'mcp:editor.open',
  // FR-MCP-013 AC-3
  'buildergate.editor.open_html': 'mcp:editor.open',
};

function holdsLead(deps: McpManagementDeps, terminals: McpTerminalView[]): boolean {
  const lead = deps.leadSessionKey?.();
  return Boolean(lead) && terminals.some(terminal => terminal.sessionKey === lead);
}

export function isMcpManagementTool(name: string): name is McpManagementToolName {
  return (MCP_MANAGEMENT_TOOL_NAMES as readonly string[]).includes(name);
}

export async function callMcpManagementTool(
  deps: McpManagementDeps,
  name: McpManagementToolName,
  actor: Rec,
  args: Rec,
): Promise<Rec> {
  const scopes = Array.isArray(actor.scopes) ? actor.scopes.map(String) : [];
  if (!scopes.includes(REQUIRED_SCOPE[name])) return { ok: false, code: 'INVALID_SCOPE' };
  const control = deps.workspaceControl;
  if (!control) return { ok: false, code: 'MCP_WORKSPACE_CONTROL_UNAVAILABLE' };
  try {
    return await dispatch(deps, control, name, actor, args);
  } catch (error) {
    return mapServiceError(error);
  }
}

async function dispatch(
  deps: McpManagementDeps,
  control: McpWorkspaceControl,
  name: McpManagementToolName,
  actor: Rec,
  args: Rec,
): Promise<Rec> {
  const workspaces = [...control.listWorkspaces()].sort((a, b) => a.sortOrder - b.sortOrder);
  const terminals = control.listTerminals();
  switch (name) {
    case 'buildergate.workspace.list':
      return { ok: true, workspaces: workspaces.map(ws => workspaceView(ws, terminals)) };
    case 'buildergate.workspace.create': {
      const created = await control.createWorkspace(optionalString(args.name));
      return { ok: true, workspace: workspaceView(created, []) };
    }
    case 'buildergate.workspace.rename': {
      const newName = optionalString(args.name);
      if (!newName) return validation({ name: 'required' });
      const target = resolveWorkspace(workspaces, args, terminals);
      if (!target.ok) return target.error;
      const renamed = await control.renameWorkspace(target.workspace.id, newName);
      return { ok: true, workspace: workspaceView(renamed, terminals) };
    }
    case 'buildergate.workspace.delete': {
      const target = resolveWorkspace(workspaces, args, terminals);
      if (!target.ok) return target.error;
      if (args.confirm !== true) return validation({ confirm: 'must be true' });
      // @req SEC-MEM-003 AC-2
      if (holdsLead(deps, terminals.filter(t => t.workspaceId === target.workspace.id))) return leadProtected();
      await control.deleteWorkspace(target.workspace.id);
      return { ok: true, deleted: { workspaceId: target.workspace.id, name: target.workspace.name } };
    }
    case 'buildergate.terminal.list': {
      if (!hasWorkspaceRef(args)) {
        return { ok: true, terminals: terminals.map(t => terminalView(t, workspaces)) };
      }
      const target = resolveWorkspace(workspaces, args, terminals);
      if (!target.ok) return target.error;
      return {
        ok: true,
        terminals: terminals.filter(t => t.workspaceId === target.workspace.id).map(t => terminalView(t, workspaces)),
      };
    }
    case 'buildergate.terminal.create': {
      if (!hasWorkspaceRef(args)) return validation({ workspaceId: 'workspaceId or workspaceName is required' });
      const read = readMission(args);
      if ('error' in read) return read.error;
      const target = resolveWorkspace(workspaces, args, terminals);
      if (!target.ok) return target.error;
      const created = await control.createTerminal(target.workspace.id, {
        ...(optionalString(args.name) ? { name: optionalString(args.name) } : {}),
        ...(optionalString(args.shell) ? { shell: optionalString(args.shell) } : {}),
        ...(optionalString(args.cwd) ? { cwd: optionalString(args.cwd) } : {}),
      });
      // @req FR-SBOARD-020 AC-1 AC-3
      if (typeof actor.sessionKey === 'string' && created.sessionKey) deps.handedOver?.({ from: { key: actor.sessionKey, name: terminals.find((t) => t.sessionKey === actor.sessionKey)?.name ?? actor.sessionKey }, to: created.sessionKey, via: 'tab' });
      return { ok: true, terminal: terminalView(created, workspaces), ...storeMission(deps.sessionBoard, actor, created.sessionKey, read.mission, false) };
    }
    case 'buildergate.terminal.delete': {
      const target = resolveTerminal(workspaces, terminals, args);
      if (!target.ok) return target.error;
      if (args.confirm !== true) return validation({ confirm: 'must be true' });
      // @req SEC-MEM-003 AC-7
      if (holdsLead(deps, [target.terminal])) return leadProtected();
      await control.deleteTerminal(target.terminal.workspaceId, target.terminal.id);
      return { ok: true, deleted: terminalView(target.terminal, workspaces) };
    }
    case 'buildergate.terminal.exec': {
      const command = typeof args.command === 'string' ? args.command.replace(/[\r\n]+$/u, '') : '';
      if (command.trim() === '') return validation({ command: 'required' });
      const target = resolveTerminal(workspaces, terminals, args);
      if (!target.ok) return target.error;
      const delivery = await control.execTerminal(target.terminal, command, actor);
      if (delivery.ok === false || delivery.accepted === false) {
        return { ...delivery, ok: false, code: typeof delivery.code === 'string' ? delivery.code : 'DELIVERY_FAILED' };
      }
      const result: Rec = { ok: true, terminalId: target.terminal.id, sessionId: target.terminal.sessionId, status: delivery.status ?? 'delivered' };
      const waitMs = clampInt(args.waitMs, 0, EXEC_MAX_WAIT_MS, 0);
      if (waitMs > 0) {
        await (deps.sleep ?? defaultSleep)(waitMs);
        const lines = clampInt(args.outputLines, 1, EXEC_MAX_LINES, EXEC_DEFAULT_LINES);
        result.output = control.readTerminalText(target.terminal.sessionId, lines) ?? '';
      }
      return result;
    }
    case 'buildergate.terminal.read': {
      const target = resolveTerminal(workspaces, terminals, args);
      if (!target.ok) return target.error;
      const lines = clampInt(args.lines, 1, EXEC_MAX_LINES, EXEC_DEFAULT_LINES);
      const output = control.readTerminalText(target.terminal.sessionId, lines);
      if (output === null) return { ok: false, code: 'TARGET_NOT_LIVE', terminalId: target.terminal.id };
      return { ok: true, terminalId: target.terminal.id, sessionId: target.terminal.sessionId, output };
    }
    case 'buildergate.editor.open_markdown':
    case 'buildergate.editor.open_code':
    case 'buildergate.editor.open_image':
    case 'buildergate.editor.open_html':
      return openInEditor(deps, control, name, workspaces, terminals, actor, args);
  }
}

// FR-MCP-012
async function openInEditor(
  deps: McpManagementDeps,
  control: McpWorkspaceControl,
  name: 'buildergate.editor.open_markdown' | 'buildergate.editor.open_code' | 'buildergate.editor.open_image' | 'buildergate.editor.open_html',
  workspaces: McpWorkspaceView[],
  terminals: McpTerminalView[],
  actor: Rec,
  args: Rec,
): Promise<Rec> {
  const kind: McpEditorKind = name === 'buildergate.editor.open_markdown' ? 'markdown'
    : name === 'buildergate.editor.open_code' ? 'code'
      : name === 'buildergate.editor.open_html' ? 'html' : 'image';
  const target = resolveEditorTerminal(workspaces, terminals, actor, args);
  if (!target.ok) return target.error;
  const terminal = target.terminal;
  const filePath = optionalString(args.filePath);
  // FR-MCP-013 AC-2: open_html takes its text as html; open_markdown as content.
  const textField = kind === 'html' ? 'html' : 'content';
  const content = typeof args[textField] === 'string' ? args[textField] as string : undefined;

  if (kind === 'html' && args.content !== undefined) {
    return validation({ content: 'buildergate.editor.open_html takes the HTML text as html' });
  }
  if (kind !== 'markdown' && kind !== 'html' && content !== undefined) {
    return validation({ content: 'only buildergate.editor.open_markdown accepts content; save the file first' });
  }
  if (!filePath && content === undefined) return validation({ filePath: `filePath or ${textField} is required` });
  let view: McpHtmlView | undefined;
  if (kind === 'html') {
    if (args.view !== undefined && !HTML_VIEWS.includes(args.view as McpHtmlView)) return validation({ view: 'must be rendered or source' });
    view = (args.view as McpHtmlView | undefined) ?? 'rendered';
  }
  if (filePath) {
    const extError = checkExtension(kind, filePath);
    if (extError) return extError;
  }

  let openPath: string;
  let created = false;
  if (content !== undefined) {
    const extension = kind === 'html' ? '.html' : '.md';
    const destination = filePath ?? `${MCP_DOCS_DIR}/${docFileName(deps.now?.() ?? new Date().toISOString(), optionalString(args.title), extension)}`;
    const info = await control.inspectEditorFile(terminal.sessionId, destination, 'write');
    if (info.exists && !info.isFile) return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { filePath: 'is a directory' } };
    if (info.exists && args.overwrite !== true) {
      return { ok: false, code: 'FILE_EXISTS', filePath: info.path, message: 'Pass overwrite: true to replace it.' };
    }
    openPath = await control.writeEditorFile(terminal.sessionId, info.path, content);
    created = true;
  } else {
    const info = await control.inspectEditorFile(terminal.sessionId, filePath!, 'open');
    if (!info.exists || !info.isFile) return { ok: false, code: 'FILE_NOT_FOUND', filePath: info.path };
    openPath = info.path;
  }

  if (view !== undefined) {
    control.openEditor({ workspaceId: terminal.workspaceId, terminalId: terminal.id, filePath: openPath, kind, view });
    return { ok: true, terminalId: terminal.id, workspaceId: terminal.workspaceId, filePath: openPath, kind, view, created };
  }
  control.openEditor({ workspaceId: terminal.workspaceId, terminalId: terminal.id, filePath: openPath, kind });
  return { ok: true, terminalId: terminal.id, workspaceId: terminal.workspaceId, filePath: openPath, kind, created };
}

function extensionOf(filePath: string): string {
  const base = filePath.split(/[\\/]/u).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

function checkExtension(kind: McpEditorKind, filePath: string): Rec | null {
  const ext = extensionOf(filePath);
  if (kind === 'markdown' && !MARKDOWN_EXTENSIONS.has(ext)) {
    return validation({ filePath: 'must be a .md or .markdown file; use buildergate.editor.open_code for other files' });
  }
  if (kind === 'code' && IMAGE_EXTENSIONS.has(ext)) {
    return validation({ filePath: 'is an image; use buildergate.editor.open_image' });
  }
  if (kind === 'html' && !HTML_EXTENSIONS.has(ext)) {
    return validation({ filePath: 'must be a .html or .htm file' });
  }
  if (kind === 'image' && !IMAGE_EXTENSIONS.has(ext)) {
    return validation({ filePath: `must be an image (${[...IMAGE_EXTENSIONS].join(', ')})` });
  }
  return null;
}

/** yyyyMMdd-HHmmss in local time, then the title as a slug. */
function docFileName(iso: string, title: string | undefined, extension = '.md'): string {
  const parsed = new Date(iso);
  const d = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const slug = (title ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48)
    .replace(/-+$/u, '');
  return slug ? `${stamp}-${slug}${extension}` : `${stamp}${extension}`;
}

/**
 * FR-MCP-012 AC-6: a session actor without mcp:terminals.exec opens files only in its own terminal,
 * which is also what an omitted address means for it.
 */
function resolveEditorTerminal(workspaces: McpWorkspaceView[], terminals: McpTerminalView[], actor: Rec, args: Rec): TerminalResolution {
  const scopes = Array.isArray(actor.scopes) ? actor.scopes.map(String) : [];
  const sessionKey = typeof actor.sessionKey === 'string' && actor.sessionKey !== '' ? actor.sessionKey : null;
  const confined = sessionKey !== null && !scopes.includes('mcp:terminals.exec');
  const addressed = Boolean(optionalString(args.terminalId) || optionalString(args.terminalName));
  if (!addressed && sessionKey !== null) {
    const own = terminals.find(t => t.sessionKey === sessionKey);
    return own ? { ok: true, terminal: own } : { ok: false, error: { ok: false, code: 'TARGET_NOT_FOUND', fieldErrors: { terminalId: 'the calling session has no terminal' } } };
  }
  const resolved = resolveTerminal(workspaces, terminals, args);
  if (resolved.ok && confined && resolved.terminal.sessionKey !== sessionKey) {
    return { ok: false, error: { ok: false, code: 'INVALID_SCOPE', message: 'A session agent opens files only in its own terminal.' } };
  }
  return resolved;
}

type WorkspaceResolution = { ok: true; workspace: McpWorkspaceView } | { ok: false; error: Rec };

function hasWorkspaceRef(args: Rec): boolean {
  return Boolean(optionalString(args.workspaceId) || optionalString(args.workspaceName));
}

function resolveWorkspace(workspaces: McpWorkspaceView[], args: Rec, terminals: McpTerminalView[]): WorkspaceResolution {
  const id = optionalString(args.workspaceId);
  const name = optionalString(args.workspaceName);
  if (!id && !name) return { ok: false, error: validation({ workspaceId: 'workspaceId or workspaceName is required' }) };
  if (id) {
    const byId = workspaces.find(ws => ws.id === id);
    if (!byId) return { ok: false, error: notFound('workspaceId', id) };
    if (name && byId.name !== name) {
      return { ok: false, error: validation({ workspaceName: `does not match workspace ${id}` }) };
    }
    return { ok: true, workspace: byId };
  }
  const exact = workspaces.filter(ws => ws.name === name);
  const matches = exact.length > 0 ? exact : workspaces.filter(ws => ws.name.toLowerCase() === name!.toLowerCase());
  if (matches.length === 0) return { ok: false, error: notFound('workspaceName', name!) };
  if (matches.length > 1) {
    return { ok: false, error: { ok: false, code: 'AMBIGUOUS_TARGET', candidates: matches.map(ws => workspaceView(ws, terminals)) } };
  }
  return { ok: true, workspace: matches[0] };
}

type TerminalResolution = { ok: true; terminal: McpTerminalView } | { ok: false; error: Rec };

function resolveTerminal(workspaces: McpWorkspaceView[], terminals: McpTerminalView[], args: Rec): TerminalResolution {
  const terminalId = optionalString(args.terminalId);
  const terminalName = optionalString(args.terminalName);
  let scope: McpWorkspaceView | null = null;
  if (hasWorkspaceRef(args)) {
    const target = resolveWorkspace(workspaces, args, terminals);
    if (!target.ok) return target;
    scope = target.workspace;
  }
  const pool = scope ? terminals.filter(t => t.workspaceId === scope!.id) : terminals;
  if (terminalId) {
    const byId = pool.find(t => t.id === terminalId);
    if (!byId) return { ok: false, error: notFound('terminalId', terminalId) };
    if (terminalName && byId.name !== terminalName) {
      return { ok: false, error: validation({ terminalName: `does not match terminal ${terminalId}` }) };
    }
    return { ok: true, terminal: byId };
  }
  if (!terminalName) return { ok: false, error: validation({ terminalId: 'terminalId or terminalName is required' }) };
  if (!scope) return { ok: false, error: validation({ workspaceId: 'terminalName needs workspaceId or workspaceName' }) };
  const matches = pool.filter(t => t.name === terminalName);
  if (matches.length === 0) return { ok: false, error: notFound('terminalName', terminalName) };
  if (matches.length > 1) {
    return { ok: false, error: { ok: false, code: 'AMBIGUOUS_TARGET', candidates: matches.map(t => terminalView(t, workspaces)) } };
  }
  return { ok: true, terminal: matches[0] };
}

function workspaceView(ws: McpWorkspaceView, terminals: McpTerminalView[]): Rec {
  return {
    workspaceId: ws.id,
    name: ws.name,
    sortOrder: ws.sortOrder,
    terminalCount: terminals.filter(t => t.workspaceId === ws.id).length,
    activeTerminalId: ws.activeTabId,
  };
}

function terminalView(t: McpTerminalView, workspaces: McpWorkspaceView[]): Rec {
  return {
    terminalId: t.id,
    sessionId: t.sessionId,
    sessionKey: t.sessionKey,
    name: t.name,
    workspaceId: t.workspaceId,
    workspaceName: workspaces.find(ws => ws.id === t.workspaceId)?.name ?? null,
    shellType: t.shellType,
    cwd: t.cwd,
    lifecycleState: t.lifecycleState,
  };
}

function mapServiceError(error: unknown): Rec {
  const code = error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code) : '';
  const message = error instanceof Error ? error.message : String(error);
  switch (code) {
    case 'WORKSPACE_NOT_FOUND':
    case 'TAB_NOT_FOUND':
    case 'SESSION_NOT_FOUND':
      return { ok: false, code: 'TARGET_NOT_FOUND', message };
    case 'INVALID_NAME':
      return { ok: false, code: 'VALIDATION_ERROR', message, fieldErrors: { name: 'must be 1-32 characters' } };
    case '':
      return { ok: false, code: 'MCP_CONTROL_ERROR', message };
    default:
      return { ok: false, code, message };
  }
}

function validation(fieldErrors: Rec): Rec {
  return { ok: false, code: 'VALIDATION_ERROR', fieldErrors };
}

function notFound(field: string, value: string): Rec {
  return { ok: false, code: 'TARGET_NOT_FOUND', fieldErrors: { [field]: `not found: ${value}` } };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
