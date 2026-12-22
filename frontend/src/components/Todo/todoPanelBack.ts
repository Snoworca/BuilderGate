// The to-do panel is a full-screen page on a phone, so the browser's back gesture closes it instead of
// leaving the app: an entry is pushed while it is open and popped again when it closes any other way.
// @req FR-UIDS-026 AC-1

export interface HistoryBackCloseEnv {
  history: { readonly state: unknown; pushState(state: unknown, unused: string): void; back(): void };
  addEventListener(type: 'popstate', listener: () => void): void;
  removeEventListener(type: 'popstate', listener: () => void): void;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export interface HistoryBackClose {
  /** Pushes (or reuses) a history entry and calls `onClose` when the user goes back past it. Returns the detach. */
  attach(onClose: () => void): () => void;
}

const KEY = '__buildergateTodoPanel';

const ownToken = (state: unknown): unknown => (state !== null && typeof state === 'object' ? (state as Record<string, unknown>)[KEY] : undefined);

export function createHistoryBackClose(env: HistoryBackCloseEnv): HistoryBackClose {
  // History entries outlive a reload, so a count that starts over would take an old page's entry for its own.
  const page = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  let opened = 0;
  // A detach waits one task before popping its entry, so a re-attach in the same task (React
  // StrictMode runs an effect, its cleanup and the effect again) keeps the entry instead of racing
  // an asynchronous back() against a new push.
  let pending: { token: string; timer: unknown } | null = null;

  return {
    attach(onClose) {
      let token: string;
      if (pending !== null && ownToken(env.history.state) === pending.token) {
        env.clearTimeout(pending.timer);
        token = pending.token;
      } else {
        if (pending !== null) env.clearTimeout(pending.timer);
        opened += 1;
        token = `${page}-${opened}`;
        env.history.pushState({ [KEY]: token }, '');
      }
      pending = null;
      let closedByBack = false;
      const onPopState = () => {
        // A pop back onto this entry (something pushed above it was closed) leaves the panel open.
        if (ownToken(env.history.state) === token) return;
        closedByBack = true;
        env.removeEventListener('popstate', onPopState);
        onClose();
      };
      env.addEventListener('popstate', onPopState);
      return () => {
        env.removeEventListener('popstate', onPopState);
        if (closedByBack) return;
        const timer = env.setTimeout(() => {
          if (pending?.token === token) pending = null;
          if (ownToken(env.history.state) === token) env.history.back();
        }, 0);
        pending = { token, timer };
      };
    },
  };
}

export const windowHistoryEnv: HistoryBackCloseEnv = {
  get history() { return window.history; },
  addEventListener: (type, listener) => window.addEventListener(type, listener),
  removeEventListener: (type, listener) => window.removeEventListener(type, listener),
  setTimeout: (callback, ms) => window.setTimeout(callback, ms),
  clearTimeout: (id) => window.clearTimeout(id as number),
};

export const todoPanelBackClose: HistoryBackClose = createHistoryBackClose(windowHistoryEnv);
