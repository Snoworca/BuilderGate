// Uploads the staged files of a composer: 3 at a time, one request per file, with progress, cancel and the
// STORAGE_MOVING wait. The transport is injected (api.ts wires the XHR upload primitive of fileTransferClient.ts).
// @req FR-MSG-033 AC-4
// @req FR-MSG-033 AC-5
// @req FR-MSG-033 AC-8
// @req FR-MSG-033 AC-9
import type { UploadEvent } from './attachmentModel.ts';

export type { UploadEvent } from './attachmentModel.ts';

export const UPLOADS_AT_ONCE = 3;
export const STORAGE_MOVING_RETRIES = 5;
export const STORAGE_MOVING_WAIT_MS = 1500;

export type UploadOutcome = { ok: true; id: string } | { ok: false; code: string };

export interface AttachmentUploadPort {
  put(roomId: string, body: Blob, signal: AbortSignal, onProgress: (sentBytes: number) => void): Promise<UploadOutcome>;
  wait(ms: number): Promise<void>;
}

export interface AttachmentUploader {
  start(key: string, roomId: string, body: Blob): void;
  cancel(key: string): void;
}

interface Job {
  readonly key: string;
  readonly roomId: string;
  readonly body: Blob;
}

export function createAttachmentUploader(port: AttachmentUploadPort, onEvent: (event: UploadEvent) => void): AttachmentUploader {
  const running = new Map<string, AbortController>();
  let queue: readonly Job[] = [];

  const current = (key: string, controller: AbortController) => running.get(key) === controller;

  const send = async (job: Job, controller: AbortController): Promise<UploadOutcome> => {
    const progress = (sentBytes: number) => {
      if (current(job.key, controller)) onEvent({ key: job.key, kind: 'progress', sentBytes });
    };
    let outcome = await port.put(job.roomId, job.body, controller.signal, progress);
    for (let retry = 0; retry < STORAGE_MOVING_RETRIES && !outcome.ok && outcome.code === 'STORAGE_MOVING' && current(job.key, controller); retry += 1) {
      await port.wait(STORAGE_MOVING_WAIT_MS);
      outcome = await port.put(job.roomId, job.body, controller.signal, progress);
    }
    return outcome;
  };

  const pump = (): void => {
    while (running.size < UPLOADS_AT_ONCE && queue.length > 0) {
      const [job, ...rest] = queue as [Job, ...Job[]];
      queue = rest;
      const controller = new AbortController();
      running.set(job.key, controller);
      void send(job, controller).then((outcome) => {
        if (!current(job.key, controller)) return;
        running.delete(job.key);
        onEvent(outcome.ok ? { key: job.key, kind: 'uploaded', id: outcome.id } : { key: job.key, kind: 'failed', code: outcome.code });
        pump();
      });
    }
  };

  const cancel = (key: string): void => {
    queue = queue.filter((job) => job.key !== key);
    const controller = running.get(key);
    if (controller === undefined) return;
    running.delete(key);
    controller.abort();
    pump();
  };

  return {
    start(key, roomId, body) {
      cancel(key);
      queue = [...queue, { key, roomId, body }];
      pump();
    },
    cancel,
  };
}
