// The composer's staging row: files picked, pasted or dropped wait here while they upload, each with progress, retry
// and remove; a messenger whose folders cannot be used says so with a way to choose them.
// @req FR-MSG-033 AC-1
// @req FR-MSG-033 AC-6
// @req FR-MSG-033 AC-7
// @req FR-MSG-033 AC-8
// @req FR-MSG-033 AC-9
// @req FR-MSG-034 AC-2
// @req FR-MSG-034 AC-5
// @req FR-MSG-030 AC-16
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { messengerApi, roomFileUploadPort } from '../../services/api.ts';
import { applyUpload, postAttachment, stageFiles, unstage, uploadedFiles, type StagedFile, type StagingRefusal } from './attachmentModel.ts';
import { createAttachmentUploader } from './attachmentUpload.ts';
import { formatFileSize } from './attachmentView.ts';
import { messengerErrorKey } from './messengerErrors.ts';
import { openMessengerSettings } from './messengerSettingsLink.ts';
import { browserPhotoPorts, makeThumb, preparePhoto } from './photoResize.ts';
import type { PendingFile } from './messengerTypes.ts';

interface Prepared {
  body: Blob;
  width?: number;
  height?: number;
  thumb?: string;
}

export interface AttachmentStagingControl {
  staged: readonly StagedFile[];
  refused: readonly StagingRefusal[];
  storageBlocked: boolean;
  add(files: readonly File[]): Promise<void>;
  remove(key: string): void;
  retry(key: string): void;
  /** The uploaded files for a send; the row is empty afterwards. */
  take(): PendingFile[];
}

let keySeq = 0;
const newKey = () => `att-${++keySeq}`;

export function useAttachmentStaging(roomId: string): AttachmentStagingControl {
  const [staged, setStaged] = useState<readonly StagedFile[]>([]);
  const [refused, setRefused] = useState<readonly StagingRefusal[]>([]);
  const [storageBlocked, setStorageBlocked] = useState(false);
  const stagedRef = useRef(staged);
  const prepared = useRef(new Map<string, Prepared>());
  const change = (next: (current: readonly StagedFile[]) => readonly StagedFile[]) => {
    stagedRef.current = next(stagedRef.current);
    setStaged(stagedRef.current);
  };

  const uploader = useMemo(() => createAttachmentUploader(roomFileUploadPort, (event) => {
    if (event.kind === 'failed' && event.code === 'STORAGE_UNAVAILABLE') setStorageBlocked(true);
    // @req FR-MSG-030 AC-16: an upload that succeeds shows the folders are usable again.
    if (event.kind === 'uploaded') setStorageBlocked(false);
    const meta = event.kind === 'uploaded' ? prepared.current.get(event.key) : undefined;
    change((current) => applyUpload(current, meta === undefined ? event : { ...event, ...(meta.width === undefined ? {} : { width: meta.width, height: meta.height }), ...(meta.thumb === undefined ? {} : { thumb: meta.thumb }) }));
  }), []);

  useEffect(() => () => {
    for (const file of stagedRef.current) uploader.cancel(file.key);
    prepared.current.clear();
    change(() => []);
    setRefused([]);
    setStorageBlocked(false);
  }, [roomId, uploader]);

  // @req FR-MSG-034 AC-2 AC-5: a photo is resized only when that is on and it is large, and gets a JPEG preview.
  const prepareAndStart = async (file: StagedFile, resize: boolean) => {
    const original = file.body as File;
    const isImage = original.type.startsWith('image/');
    const ports = browserPhotoPorts();
    const photo = isImage ? await preparePhoto(original, resize, ports) : { body: original };
    const thumb = isImage ? await makeThumb(photo.body, ports) : null;
    if (!stagedRef.current.some((candidate) => candidate.key === file.key)) return;
    prepared.current.set(file.key, { ...photo, ...(thumb === null ? {} : { thumb }) });
    uploader.start(file.key, roomId, photo.body);
  };

  return {
    staged,
    refused,
    storageBlocked,
    async add(files) {
      if (files.length === 0) return;
      const settings = await messengerApi.settings().catch(() => null);
      if (settings?.storage?.state === 'storage-unavailable') {
        setStorageBlocked(true);
        return;
      }
      setStorageBlocked(false);
      const result = stageFiles(stagedRef.current, files, { maxFileBytes: settings?.maxFileBytes ?? Number.MAX_SAFE_INTEGER, newKey });
      change(() => result.staged);
      setRefused(result.refused);
      // @req FR-MSG-033 AC-8: a photo the browser cannot prepare fails like an upload, with retry and remove.
      for (const file of result.added) {
        prepareAndStart(file, settings?.photoResize !== false).catch(() => {
          change((current) => applyUpload(current, { key: file.key, kind: 'failed', code: 'PREPARE_FAILED' }));
        });
      }
    },
    remove(key) {
      uploader.cancel(key);
      prepared.current.delete(key);
      change((current) => unstage(current, key));
    },
    retry(key) {
      const file = stagedRef.current.find((candidate) => candidate.key === key);
      if (file === undefined) return;
      change((current) => applyUpload(current, { key, kind: 'progress', sentBytes: 0 }));
      uploader.start(key, roomId, prepared.current.get(key)?.body ?? file.body);
    },
    take() {
      // @req FR-MSG-033 AC-7 AC-12
      const files = uploadedFiles(stagedRef.current).map((file) => ({ ...postAttachment(file), body: prepared.current.get(file.key)?.body ?? file.body }));
      prepared.current.clear();
      change(() => []);
      setRefused([]);
      return files;
    },
  };
}

function refusalText(refusal: StagingRefusal): string {
  return refusal.code === 'FILE_TOO_LARGE'
    ? t('messenger.attachment.refusedTooLarge', { name: refusal.name, size: formatFileSize(refusal.limitBytes ?? 0) })
    : t('messenger.attachment.refusedTooMany', { name: refusal.name });
}

function progressText(file: StagedFile): string {
  if (file.status === 'uploading') return `${t('messenger.attachment.uploading')} ${file.size === 0 ? 0 : Math.round((file.sentBytes / file.size) * 100)}%`;
  if (file.status === 'failed') return t(messengerErrorKey(file.code) ?? 'messenger.delivery.failed');
  return formatFileSize(file.size);
}

export function AttachmentStaging({ control }: { control: AttachmentStagingControl }) {
  const { staged, refused, storageBlocked } = control;
  if (staged.length === 0 && refused.length === 0 && !storageBlocked) return null;
  return (
    <div className="msgr-att-staging">
      {storageBlocked && (
        <div className="msgr-att-storage" role="alert">
          <span>{t('messenger.attachment.storageUnavailable')}</span>
          <Button size="sm" variant="secondary" onClick={openMessengerSettings}>{t('messenger.attachment.chooseFolders')}</Button>
        </div>
      )}
      {refused.map((refusal) => <div key={`${refusal.code}:${refusal.name}`} className="msgr-att-refused" role="alert">{refusalText(refusal)}</div>)}
      {staged.length > 0 && (
        <div className="msgr-att-staged">
          {staged.map((file) => (
            <div key={file.key} className={`msgr-att-chip is-${file.status}`}>
              <span className="msgr-att-name">{file.name}</span>
              <span className="msgr-att-size">{progressText(file)}</span>
              {file.status === 'failed' && <Button size="sm" variant="secondary" onClick={() => control.retry(file.key)}>{t('messenger.attachment.retry')}</Button>}
              <Button size="sm" variant="danger-text" onClick={() => control.remove(file.key)}>{t('messenger.attachment.remove')}</Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
