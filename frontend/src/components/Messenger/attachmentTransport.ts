// The room file upload over the XHR upload primitive of fileTransferClient.ts: one PUT per file, every ending a code.
// @req FR-MSG-033 AC-4
import { sendBlob, type XhrLike } from '../fileExplorer/fileTransferClient.ts';
import type { AttachmentUploadPort, UploadOutcome } from './attachmentUpload.ts';

export interface RoomFileUploadDeps {
  apiBase: string;
  getAuthHeaders: () => HeadersInit;
  createXhr: () => XhrLike;
}

interface UploadAnswer {
  ok?: unknown;
  id?: unknown;
  code?: unknown;
}

function readAnswer(text: string): UploadAnswer | null {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === 'object' && value !== null ? value as UploadAnswer : null;
  } catch {
    return null;
  }
}

function answerOf(status: number, text: string): UploadOutcome {
  const body = readAnswer(text);
  if (body === null) return { ok: false, code: 'BAD_RESPONSE' };
  if (status >= 200 && status < 300 && body.ok === true && typeof body.id === 'string') return { ok: true, id: body.id };
  return { ok: false, code: typeof body.code === 'string' ? body.code : `HTTP_${status}` };
}

export function createRoomFileUploadPort(deps: RoomFileUploadDeps): AttachmentUploadPort {
  return {
    async put(roomId, body, signal, onProgress) {
      const result = await sendBlob(deps.createXhr, {
        url: `${deps.apiBase}/messenger/rooms/${encodeURIComponent(roomId)}/files`,
        headers: deps.getAuthHeaders(),
        body,
        signal,
        onProgress,
      });
      if (result.kind === 'aborted') return { ok: false, code: 'ABORTED' };
      if (result.kind === 'dropped') return { ok: false, code: 'NETWORK' };
      return answerOf(result.status, result.responseText);
    },
    wait: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  };
}
