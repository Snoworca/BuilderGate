// The composer's staging row as plain data: which files are staged, how far each upload is, and what a post carries.
// @req FR-MSG-033 AC-6
// @req FR-MSG-033 AC-7
// @req FR-MSG-033 AC-8
// @req FR-MSG-033 AC-9
// @req FR-MSG-033 AC-12
// @req FR-MSG-033 AC-13
export const ATTACHMENTS_MAX = 10;

export type StagedStatus = 'uploading' | 'uploaded' | 'failed' | 'upload-again';

export interface StagedFile {
  readonly key: string;
  readonly name: string;
  readonly size: number;
  readonly type: string;
  readonly body: Blob;
  readonly status: StagedStatus;
  readonly sentBytes: number;
  readonly id?: string;
  readonly code?: string;
  readonly width?: number;
  readonly height?: number;
  readonly thumb?: string;
}

export interface StagingRefusal {
  readonly name: string;
  readonly code: 'FILE_TOO_LARGE' | 'TOO_MANY_FILES';
  readonly limitBytes: number | undefined;
}

export type UploadEvent =
  | { key: string; kind: 'progress'; sentBytes: number }
  | { key: string; kind: 'uploaded'; id: string; width?: number; height?: number; thumb?: string }
  | { key: string; kind: 'failed'; code: string };

export interface PostAttachment {
  id: string;
  name: string;
  width?: number;
  height?: number;
  thumb?: string;
}

export function stageFiles(
  current: readonly StagedFile[],
  files: readonly File[],
  options: { maxFileBytes: number; newKey: () => string },
): { staged: StagedFile[]; added: StagedFile[]; refused: StagingRefusal[] } {
  const added: StagedFile[] = [];
  const refused: StagingRefusal[] = [];
  for (const file of files) {
    if (file.size > options.maxFileBytes) {
      refused.push({ name: file.name, code: 'FILE_TOO_LARGE', limitBytes: options.maxFileBytes });
    } else if (current.length + added.length >= ATTACHMENTS_MAX) {
      refused.push({ name: file.name, code: 'TOO_MANY_FILES', limitBytes: undefined });
    } else {
      added.push({ key: options.newKey(), name: file.name, size: file.size, type: file.type, body: file, status: 'uploading', sentBytes: 0 });
    }
  }
  return { staged: [...current, ...added], added, refused };
}

export function canSendStaged(text: string, staged: readonly StagedFile[]): boolean {
  return (text.trim() !== '' || staged.length > 0) && staged.every((file) => file.status === 'uploaded');
}

function patched(file: StagedFile, event: UploadEvent): StagedFile {
  const { code: _code, id: _id, ...rest } = file;
  switch (event.kind) {
    case 'progress':
      return { ...rest, status: 'uploading', sentBytes: event.sentBytes };
    case 'uploaded':
      return { ...rest, status: 'uploaded', sentBytes: file.size, id: event.id, width: event.width ?? file.width, height: event.height ?? file.height, thumb: event.thumb ?? file.thumb };
    case 'failed':
      return { ...rest, status: 'failed', code: event.code };
  }
}

export function applyUpload(staged: readonly StagedFile[], event: UploadEvent): readonly StagedFile[] {
  if (!staged.some((file) => file.key === event.key)) return staged;
  return staged.map((file) => (file.key === event.key ? patched(file, event) : file));
}

export function unstage(staged: readonly StagedFile[], key: string): StagedFile[] {
  return staged.filter((file) => file.key !== key);
}

export function markUploadAgain(staged: readonly StagedFile[], fileId: string): StagedFile[] {
  return staged.map((file) => {
    if (file.id !== fileId) return file;
    const { id: _id, ...rest } = file;
    return { ...rest, status: 'upload-again', sentBytes: 0 };
  });
}

export type UploadedFile = StagedFile & { readonly id: string };

// @req FR-MSG-033 AC-7 AC-12: the same bytes upload to one id, so a send carries each id once, the first kept.
export function uploadedFiles(staged: readonly StagedFile[]): UploadedFile[] {
  const seen = new Set<string>();
  return staged.flatMap((file) => {
    if (file.id === undefined || seen.has(file.id)) return [];
    seen.add(file.id);
    return [file as UploadedFile];
  });
}

export function postAttachment(file: UploadedFile): PostAttachment {
  return {
    id: file.id,
    name: file.name,
    ...(file.width === undefined ? {} : { width: file.width }),
    ...(file.height === undefined ? {} : { height: file.height }),
    ...(file.thumb === undefined ? {} : { thumb: file.thumb }),
  };
}

export function postAttachments(staged: readonly StagedFile[]): PostAttachment[] {
  return uploadedFiles(staged).map(postAttachment);
}
