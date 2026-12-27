export type TerminalClipboardSource =
  | 'keyboard'
  | 'tab-context-menu'
  | 'grid-context-menu'
  | 'command-preset'
  // FR-CMP-003 AC-3: the session composer's send, through the same paste path.
  | 'composer'
  // SEC-BGSTAB-001 AC-5: 터미널이 OSC52 로 요청한 클립보드 쓰기. 사용자 행위가 아니므로
  // copySelection 이 아니라 copyText 로 들어오며, generation guard 와 관측 채널은
  // 나머지 네 경로와 똑같이 상속한다.
  | 'osc52';

export interface TerminalClipboardTarget {
  terminalIdentity: object;
  sessionId: string;
  sessionGeneration: number;
  viewGeneration: number;
}

export interface TerminalClipboardSelection {
  text: string;
  rangeKey: string;
}

export type TerminalClipboardActionResult =
  | {
      ok: true;
      action: 'copy' | 'paste';
      source: TerminalClipboardSource;
    }
  | {
      ok: false;
      action: 'copy' | 'paste';
      source: TerminalClipboardSource;
      reason:
        | 'no-selection'
        | 'clipboard-read-failed'
        | 'clipboard-write-failed'
        | 'context-changed'
        | string;
    };

export interface TerminalClipboardObservation {
  action: 'copy' | 'paste';
  source: TerminalClipboardSource;
  outcome: 'accepted' | 'rejected';
  reason?: string;
  payloadBytes: number;
  sessionId?: string;
  sessionGeneration?: number;
  viewGeneration?: number;
}

export interface TerminalClipboardCoordinatorOptions {
  captureTarget: () => TerminalClipboardTarget | null;
  isTargetCurrent: (target: TerminalClipboardTarget) => boolean;
  captureSelection: (target: TerminalClipboardTarget) => TerminalClipboardSelection | null;
  isSelectionCurrent: (
    target: TerminalClipboardTarget,
    selection: TerminalClipboardSelection,
  ) => boolean;
  readClipboardText: () => Promise<string>;
  writeClipboardText: (text: string) => Promise<void>;
  admitPaste: (
    target: TerminalClipboardTarget,
    text: string,
    source: TerminalClipboardSource,
  ) => { ok: true } | { ok: false; reason: string };
  clearSelection: (target: TerminalClipboardTarget) => void;
  focus: (target: TerminalClipboardTarget) => void;
  observe: (event: TerminalClipboardObservation) => void;
}

export interface TerminalClipboardCoordinator {
  copySelection(source: TerminalClipboardSource): Promise<TerminalClipboardActionResult>;
  /**
   * 선택 영역이 아니라 주어진 텍스트를 클립보드에 쓴다 (SEC-BGSTAB-001 AC-5).
   *
   * copySelection 과 달리 선택을 지우지도 포커스를 옮기지도 않는다. 사용자가 요청한
   * 복사가 아니기 때문이다 — 그렇게 하면 타이핑 중인 사용자의 커서가 움직인다.
   *
   * onWritten runs as soon as the clipboard has changed, also when the result is then
   * 'context-changed' because the tab was left meanwhile (SEC-BGSTAB-015).
   */
  copyText(
    text: string,
    source: TerminalClipboardSource,
    onWritten?: () => void,
  ): Promise<TerminalClipboardActionResult>;
  pasteClipboard(source: TerminalClipboardSource): Promise<TerminalClipboardActionResult>;
  pasteText(text: string, source: TerminalClipboardSource): TerminalClipboardActionResult;
  activate(): void;
  dispose(): void;
}

const textEncoder = new TextEncoder();

export function createTerminalClipboardCoordinator(
  options: TerminalClipboardCoordinatorOptions,
): TerminalClipboardCoordinator {
  let disposed = false;
  let lifecycleGeneration = 1;

  const observe = (
    action: 'copy' | 'paste',
    source: TerminalClipboardSource,
    outcome: 'accepted' | 'rejected',
    payloadBytes: number,
    target: TerminalClipboardTarget | null,
    reason?: string,
  ): void => {
    options.observe({
      action,
      source,
      outcome,
      ...(reason ? { reason } : {}),
      payloadBytes,
      ...(target
        ? {
            sessionId: target.sessionId,
            sessionGeneration: target.sessionGeneration,
            viewGeneration: target.viewGeneration,
          }
        : {}),
    });
  };

  const reject = (
    action: 'copy' | 'paste',
    source: TerminalClipboardSource,
    reason: string,
    payloadBytes: number,
    target: TerminalClipboardTarget | null,
  ): TerminalClipboardActionResult => {
    observe(action, source, 'rejected', payloadBytes, target, reason);
    return { ok: false, action, source, reason };
  };

  const isCurrent = (
    target: TerminalClipboardTarget,
    operationGeneration: number,
  ): boolean => (
    !disposed
    && lifecycleGeneration === operationGeneration
    && options.isTargetCurrent(target)
  );

  const pasteCapturedText = (
    target: TerminalClipboardTarget,
    text: string,
    source: TerminalClipboardSource,
    operationGeneration: number,
  ): TerminalClipboardActionResult => {
    const payloadBytes = textEncoder.encode(text).byteLength;
    if (!isCurrent(target, operationGeneration)) {
      return reject('paste', source, 'context-changed', payloadBytes, target);
    }

    const admission = options.admitPaste(target, text, source);
    if (!admission.ok) {
      return reject('paste', source, admission.reason, payloadBytes, target);
    }

    if (isCurrent(target, operationGeneration)) {
      options.focus(target);
    }
    observe('paste', source, 'accepted', payloadBytes, target);
    return { ok: true, action: 'paste', source };
  };

  return {
    async copySelection(source) {
      const operationGeneration = lifecycleGeneration;
      const target = disposed ? null : options.captureTarget();
      if (!target || !isCurrent(target, operationGeneration)) {
        return reject('copy', source, 'context-changed', 0, target);
      }

      const selection = options.captureSelection(target);
      if (!selection || selection.text.length === 0) {
        return reject('copy', source, 'no-selection', 0, target);
      }
      const payloadBytes = textEncoder.encode(selection.text).byteLength;

      // Issue #16 criterion 4 / FR-BGSTAB-029 AC-3: verify identity BEFORE
      // committing anything to the clipboard. The previous order wrote first
      // and checked afterwards, so a selection that could not be verified had
      // already reached the clipboard by the time it was refused -- and the
      // refusal returned without clearing, leaving the user holding wrong text
      // next to a selection that looked like it matched.
      //
      // The reachable case is a reflowing column resize: xterm keeps its own
      // selection pinned to the old coordinates over different content, so text
      // and rangeKey still compare equal and only the selection anchor catches
      // the divergence (see isSelectionCurrent in TerminalView.tsx).
      if (!isCurrent(target, operationGeneration)) {
        // No clear here on purpose: clearSelection() acts on whatever terminal
        // is live now, not on `target`, so clearing a replaced target would
        // wipe the incoming one's selection.
        return reject('copy', source, 'context-changed', payloadBytes, target);
      }
      if (!options.isSelectionCurrent(target, selection)) {
        options.clearSelection(target);
        return reject('copy', source, 'context-changed', payloadBytes, target);
      }

      try {
        await options.writeClipboardText(selection.text);
      } catch {
        return reject('copy', source, 'clipboard-write-failed', payloadBytes, target);
      }

      // Mid-flight replacement is a different case and keeps FR-BGSTAB-021
      // AC-1's preserve-the-selection rule: here the user made a NEW selection
      // (or switched tabs) while the write was in flight, and clearing would
      // destroy that action rather than protect it.
      if (
        !isCurrent(target, operationGeneration)
        || !options.isSelectionCurrent(target, selection)
      ) {
        return reject('copy', source, 'context-changed', payloadBytes, target);
      }

      options.clearSelection(target);
      options.focus(target);
      observe('copy', source, 'accepted', payloadBytes, target);
      return { ok: true, action: 'copy', source };
    },

    async copyText(text, source, onWritten) {
      const operationGeneration = lifecycleGeneration;
      const payloadBytes = textEncoder.encode(text).byteLength;
      const target = disposed ? null : options.captureTarget();
      if (!target || !isCurrent(target, operationGeneration)) {
        return reject('copy', source, 'context-changed', payloadBytes, target);
      }

      try {
        await options.writeClipboardText(text);
      } catch {
        return reject('copy', source, 'clipboard-write-failed', payloadBytes, target);
      }
      onWritten?.();

      // 쓰기가 도는 동안 탭이 교체됐을 수 있다. 그 경우 성공으로 보고하면 사라진
      // 세션이 한 일을 현재 세션의 결과처럼 기록하게 된다.
      if (!isCurrent(target, operationGeneration)) {
        return reject('copy', source, 'context-changed', payloadBytes, target);
      }

      observe('copy', source, 'accepted', payloadBytes, target);
      return { ok: true, action: 'copy', source };
    },

    async pasteClipboard(source) {
      const operationGeneration = lifecycleGeneration;
      const target = disposed ? null : options.captureTarget();
      if (!target || !isCurrent(target, operationGeneration)) {
        return reject('paste', source, 'context-changed', 0, target);
      }

      let text: string;
      try {
        text = await options.readClipboardText();
      } catch {
        return reject('paste', source, 'clipboard-read-failed', 0, target);
      }

      if (!isCurrent(target, operationGeneration)) {
        return reject(
          'paste',
          source,
          'context-changed',
          textEncoder.encode(text).byteLength,
          target,
        );
      }
      return pasteCapturedText(target, text, source, operationGeneration);
    },

    pasteText(text, source) {
      const operationGeneration = lifecycleGeneration;
      const target = disposed ? null : options.captureTarget();
      if (!target) {
        return reject(
          'paste',
          source,
          'context-changed',
          textEncoder.encode(text).byteLength,
          null,
        );
      }
      return pasteCapturedText(target, text, source, operationGeneration);
    },

    activate() {
      if (!disposed) {
        return;
      }
      disposed = false;
      lifecycleGeneration += 1;
    },

    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      lifecycleGeneration += 1;
    },
  };
}
