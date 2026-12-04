/**
 * REL-BGSTAB-062. Lifecycle fixes for sessions on node-pty's bundled conpty.dll.
 *
 * node-pty 1.1.0 in dll mode releases the conout worker thread only when output arrives
 * after kill(), and never after the shell exits on its own, so every closed session left
 * a worker and its pipes behind (measured: 0 of 8 workers terminated, RSS +93 MB). Its
 * exit event also waits for every console client to leave, and a resize in that window
 * throws "Cannot resize a pty that has already exited".
 */

interface BundledConptyAgent {
  _conoutSocketWorker?: { dispose?: () => void };
  _inSocket?: { destroy?: () => void };
}

interface GuardablePty {
  _agent?: BundledConptyAgent;
  kill(signal?: string): void;
  resize?(cols: number, rows: number): void;
  onExit?(listener: (event: { exitCode: number }) => void): unknown;
}

export const BUNDLED_CONPTY_RELEASE_DELAY_MS = 1000;

// @req REL-BGSTAB-062 AC-6
export function guardBundledConptyLifecycle(
  pty: unknown,
  options: { releaseDelayMs?: number } = {},
): boolean {
  const target = pty as GuardablePty | null;
  const agent = target?._agent;
  if (!target || !agent || !agent._conoutSocketWorker || typeof target.kill !== 'function') return false;
  const delay = options.releaseDelayMs ?? BUNDLED_CONPTY_RELEASE_DELAY_MS;
  let released = false;
  let exited = false;
  const release = () => {
    if (released) return;
    released = true;
    // The delay lets the last output of the session drain before the worker goes.
    const timer = setTimeout(() => {
      try { agent._conoutSocketWorker?.dispose?.(); } catch { /* already gone */ }
      try { agent._inSocket?.destroy?.(); } catch { /* already gone */ }
    }, delay);
    (timer as { unref?: () => void }).unref?.();
  };
  const kill = target.kill;
  target.kill = function guardedKill(this: GuardablePty, signal?: string) {
    try {
      kill.call(this, signal);
    } finally {
      release();
    }
  };
  const resize = target.resize;
  if (typeof resize === 'function') {
    target.resize = function guardedResize(this: GuardablePty, cols: number, rows: number) {
      try {
        resize.call(this, cols, rows);
      } catch (error) {
        if (!exited && !/already exited/i.test(error instanceof Error ? error.message : String(error))) throw error;
      }
    };
  }
  target.onExit?.(() => {
    exited = true;
    release();
  });
  return true;
}

/**
 * OpenConsole starts by asking the terminal for its device attributes (DA1, ESC [ c) and
 * holds the session up to about 3 s until it hears back. A session created before any
 * browser is attached never gets an answer, and an attached browser would answer a
 * second time, which reaches the program as typed input. So the server answers the
 * startup query itself, with the reply xterm.js gives, and keeps it from the browser.
 */
export const DA1_QUERY = '\x1b[c';
export const DA1_REPLY = '\x1b[?1;2c';
export const STARTUP_DA1_SCAN_BYTES = 256;

// @req REL-BGSTAB-062 AC-7
export function createStartupDa1Responder(
  write: (data: string) => void,
  budget: number = STARTUP_DA1_SCAN_BYTES,
): (chunk: string) => string {
  let active = true;
  let scanned = 0;
  return (chunk: string) => {
    if (!active) return chunk;
    const index = chunk.indexOf(DA1_QUERY);
    if (index >= 0 && scanned + index < budget) {
      active = false;
      write(DA1_REPLY);
      return chunk.slice(0, index) + chunk.slice(index + DA1_QUERY.length);
    }
    scanned += chunk.length;
    if (scanned >= budget) active = false;
    return chunk;
  };
}
