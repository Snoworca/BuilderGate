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
const ERROR_LINE_PATTERN = /\[fatal\]|\berror\b/i;
const READ_CHUNK_BYTES = 64 * 1024;

function readLogSize(logPath) {
  const stat = fs.statSync(logPath, { throwIfNoEntry: false });
  return stat ? stat.size : 0;
}

/**
 * Reads what was appended to the log since the last call and returns the complete lines.
 * The tail of an unfinished line is kept for the next call.
 */
function createLogFollower(logPath) {
  let offset = readLogSize(logPath);
  let decoder = new StringDecoder('utf8');
  let unfinishedLine = '';

  function readAppendedText(size) {
    let text = '';
    const fd = fs.openSync(logPath, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(size - offset, READ_CHUNK_BYTES));
      while (offset < size) {
        const bytesRead = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (bytesRead <= 0) {
          break;
        }
        offset += bytesRead;
        text += decoder.write(buffer.subarray(0, bytesRead));
      }
    } finally {
      fs.closeSync(fd);
    }
    return text;
  }

  function readNewLines() {
    const size = readLogSize(logPath);
    if (size < offset) {
      // The log was rotated away or truncated: what is there now is a new file.
      offset = 0;
      decoder = new StringDecoder('utf8');
      unfinishedLine = '';
    }
    if (size === offset) {
      return [];
    }

    let text;
    try {
      text = readAppendedText(size);
    } catch {
      // The file can be rotated between the size check and the read. Following the log is a
      // convenience; it must never stop the start it is reporting on.
      return [];
    }

    const pieces = (unfinishedLine + text).split('\n');
    unfinishedLine = pieces.pop();
    return pieces.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  }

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
}) {
  const follower = createLogFollower(logPath);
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
