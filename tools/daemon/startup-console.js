'use strict';

const fs = require('fs');
const { StringDecoder } = require('string_decoder');

const { maskSecretText } = require('./log');

/**
 * FR-BGSTAB-044 (#379). A daemon start used to print one line and then stay silent for up to
 * 180 seconds, because the app's output goes to the daemon log file only. The launcher follows
 * that file here and shows each new line on the console until the app is ready.
 */

const LOG_POLL_INTERVAL_MS = 250;
const QUIET_NOTICE_MS = 10000;
const MAX_REMEMBERED_ERROR_LINES = 3;
// An exception line ("TypeError: ...", "Error: ...") or the server's own [Fatal] marker. The word
// "error" alone is not enough: telemetry prints "error: null" and handlers log "error handler".
const ERROR_LINE_PATTERN = /\[[Ff]atal\]|\b(?:[A-Z]\w*)?Error\b/;
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Reads what was appended to the log since the last call and returns the complete lines.
 * The tail of an unfinished line is kept for the next call.
 *
 * Following the log is a convenience: it must never stop the start it is reporting on. No call
 * here throws; a log that cannot be read goes to onReadFailure and yields no lines.
 */
function createLogFollower(logPath, fileSystem, onReadFailure) {
  // Unknown until the size can be read once: following begins at the end of what is there then.
  let offset = null;
  let decoder = new StringDecoder('utf8');
  let unfinishedLine = '';

  function readAppendedText() {
    const stat = fileSystem.statSync(logPath, { throwIfNoEntry: false });
    const size = stat ? stat.size : 0;
    if (offset === null) {
      offset = size;
      return '';
    }
    if (size < offset) {
      // The log was rotated away or truncated: what is there now is a new file.
      offset = 0;
      decoder = new StringDecoder('utf8');
      unfinishedLine = '';
    }
    if (size === offset) {
      return '';
    }

    let text = '';
    const fd = fileSystem.openSync(logPath, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(size - offset, READ_CHUNK_BYTES));
      while (offset < size) {
        const bytesRead = fileSystem.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (bytesRead <= 0) {
          break;
        }
        offset += bytesRead;
        text += decoder.write(buffer.subarray(0, bytesRead));
      }
    } finally {
      fileSystem.closeSync(fd);
    }
    return text;
  }

  function readNewLines() {
    let text;
    try {
      text = readAppendedText();
    } catch (error) {
      // ENOENT is a rotation between the size check and the read, not a log that cannot be read.
      if (error?.code !== 'ENOENT') {
        onReadFailure(error);
      }
      return [];
    }
    if (text === '') {
      return [];
    }

    const pieces = (unfinishedLine + text).split('\n');
    unfinishedLine = pieces.pop();
    return pieces.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  }

  readNewLines();
  return { readNewLines };
}

function formatWaitingLine(elapsedMs) {
  return `[start] Still waiting for BuilderGate to become ready (${Math.floor(elapsedMs / 1000)}s elapsed)...`;
}

/**
 * Follows the daemon log from its current end and writes each new line to the console.
 * The clock and the timers are injected so that a test never waits.
 */
function startStartupConsole({
  logPath,
  write,
  now = Date.now,
  timers = { setInterval, clearInterval },
  pollIntervalMs = LOG_POLL_INTERVAL_MS,
  quietNoticeMs = QUIET_NOTICE_MS,
  fileSystem = fs,
}) {
  let readFailureShown = false;
  const follower = createLogFollower(logPath, fileSystem, (error) => {
    if (readFailureShown) {
      return;
    }
    readFailureShown = true;
    write(`[start] Cannot read the daemon log, so its lines are not shown here: ${error.message}`);
  });
  const startedAt = now();
  const errorLines = [];
  let lastActivityAt = startedAt;
  let stopped = false;

  // @req FR-BGSTAB-044 AC-1 AC-6
  function showNewLines() {
    const lines = follower.readNewLines();
    for (const line of lines) {
      const masked = maskSecretText(line);
      write(masked);
      if (ERROR_LINE_PATTERN.test(masked)) {
        errorLines.push(masked);
        if (errorLines.length > MAX_REMEMBERED_ERROR_LINES) {
          errorLines.shift();
        }
      }
    }
    return lines.length;
  }

  function poll() {
    if (stopped) {
      return;
    }

    const at = now();
    if (showNewLines() > 0) {
      lastActivityAt = at;
      return;
    }

    // @req FR-BGSTAB-044 AC-2
    if (at - lastActivityAt >= quietNoticeMs) {
      lastActivityAt = at;
      write(formatWaitingLine(at - startedAt));
    }
  }

  const timer = timers.setInterval(poll, pollIntervalMs);

  return {
    // @req FR-BGSTAB-044 AC-5
    stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      timers.clearInterval(timer);
      showNewLines();
    },
    lastErrorLines: () => [...errorLines],
  };
}

// @req FR-BGSTAB-044 AC-3 AC-4 AC-6
function reportStartFailure({ reason, logPath, errorLines = [], write }) {
  write(maskSecretText(`[start] Failed: ${reason}`));
  for (const line of errorLines) {
    write(maskSecretText(`[start] Last error: ${line}`));
  }
  write(`[start] Log file: ${logPath}`);
}

module.exports = {
  QUIET_NOTICE_MS,
  reportStartFailure,
  startStartupConsole,
};
