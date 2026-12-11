// @req FR-MCP-034 AC-1 AC-2 AC-5: what the bottom of a Claude Code screen says about a subagent view.
//
// Claude Code 2.1.346 draws the input box between two rule lines. In a subagent (teammate) view the
// rule above the prompt ends with "@<name>" and the one input box goes to that agent (#430). Under
// the input it lists main and the agents; a leading "❯" marks the panel cursor and "●" the one shown.

export interface ClaudePanelRow {
  name: string;
  cursor: boolean;
  shown: boolean;
}

export interface ClaudeSubagentView {
  /** subagent: the prompt goes to an agent; main: the main conversation; unknown: no Claude Code input box. */
  view: 'subagent' | 'main' | 'unknown';
  agent?: string;
  panel: ClaudePanelRow[];
}

const RULE = /^─{8,}(?:\s@(\S+)\s─+)?\s*$/u;
const PROMPT = /^❯/u;
const PANEL_ROW = /^\s*(❯\s+)?([●◯])\s+(\S+)/u;

export function readClaudeSubagentView(screen: string | null | undefined): ClaudeSubagentView {
  const rows = (screen ?? '').split(/\r?\n/u).map((row) => row.trimEnd());
  let top = -1;
  for (let index = rows.length - 2; index >= 0; index -= 1) {
    if (RULE.test(rows[index]) && PROMPT.test(rows[index + 1])) {
      top = index;
      break;
    }
  }
  if (top < 0) return { view: 'unknown', panel: [] };
  let bottom = top + 2;
  while (bottom < rows.length && !RULE.test(rows[bottom])) bottom += 1;
  const panel: ClaudePanelRow[] = [];
  for (const row of rows.slice(bottom + 1)) {
    const match = PANEL_ROW.exec(row);
    if (match) panel.push({ name: match[3], cursor: match[1] !== undefined, shown: match[2] === '●' });
  }
  const agent = RULE.exec(rows[top])?.[1];
  return agent === undefined ? { view: 'main', panel } : { view: 'subagent', agent, panel };
}

/**
 * @req FR-MCP-034 AC-2 AC-6: the one key that brings a subagent view closer to the main conversation:
 * Down into the panel, Up to the main row, Enter only on it. Null when there is nothing to do or no way.
 */
export function nextReturnKey(view: ClaudeSubagentView): 'up' | 'down' | 'enter' | null {
  if (view.view !== 'subagent') return null;
  const main = view.panel.findIndex((row) => row.name === 'main');
  if (main < 0) return null;
  const cursor = view.panel.findIndex((row) => row.cursor);
  if (cursor < 0) return 'down';
  if (cursor === main) return 'enter';
  return main < cursor ? 'up' : 'down';
}
