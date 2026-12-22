// FR-SBOARD-024: opens and closes the session board while the server runs, as the setting says.
import type { GatewayLines } from './reportRouting.js';
import { SESSION_BOARD_OFF, startSessionBoardFeature, type SessionBoardFeature, type SessionBoardFeatureDeps } from './sessionBoardFeature.js';

export const SESSION_BOARD_SWITCHED_EVENT = 'session-board:switched';

export interface SessionBoardSwitchDeps extends SessionBoardFeatureDeps {
  gatewayLines: GatewayLines;
  /** The setting, read each time it is followed. */
  enabled: () => boolean;
  /** Told as soon as the board may no longer be used, and once it can be. */
  changed: (feature: SessionBoardFeature) => void;
}

export interface SessionBoardSwitch {
  /** Brings the board to what the setting says; resolves once that is done. */
  follow(): Promise<void>;
  /** The server stops: the board closes for good, and the waiting reports stay in the inbox. */
  stop(): Promise<void>;
}

type CwdListener = Parameters<SessionBoardFeatureDeps['onTabCwdChanged']>[0];

// @req FR-SBOARD-024 AC-2 AC-7 AC-10
export function createSessionBoardSwitch(deps: SessionBoardSwitchDeps): SessionBoardSwitch {
  let current: SessionBoardFeature = SESSION_BOARD_OFF;
  let on = false;
  let stopped = false;
  let turn: Promise<void> = Promise.resolve();
  // The workspace service cannot forget a listener, so it gets one for all the boards.
  let cwdListener: CwdListener | null = null;
  deps.onTabCwdChanged((change) => cwdListener?.(change));

  const become = (feature: SessionBoardFeature) => {
    current = feature;
    deps.changed(feature);
    deps.broadcast(SESSION_BOARD_SWITCHED_EVENT, {});
  };
  const open = async () => become(await startSessionBoardFeature({ ...deps, onTabCwdChanged: (listener) => { cwdListener = listener; } }));
  const close = async () => {
    const closing = current;
    cwdListener = null;
    become(SESSION_BOARD_OFF);
    if (closing.ok) await closing.close({ handOutReports: true });
  };
  // One at a time: two boards never hold the file.
  const next = (step: () => Promise<void>) => {
    turn = turn.then(step).catch((error) => console.warn('[SessionBoard] could not switch the session board:', error));
    return turn;
  };
  return {
    follow: () => next(async () => {
      if (stopped || deps.enabled() === on) return;
      on = !on;
      await (on ? open() : close());
    }),
    stop: () => {
      if (stopped) return turn;
      stopped = true;
      return next(async () => { if (current.ok) await current.close(); });
    },
  };
}
