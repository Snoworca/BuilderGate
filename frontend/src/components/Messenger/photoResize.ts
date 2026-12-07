// @req FR-MSG-034 AC-2
// @req FR-MSG-034 AC-3
// @req FR-MSG-034 AC-4
// @req FR-MSG-034 AC-5
export const PHOTO_LONG_SIDE = 2560;
export const THUMB_LONG_SIDE = 320;
export const THUMB_BYTES_MAX = 30 * 1024;

const RESIZABLE_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp']);
const RESIZE_QUALITY = 0.9;
const THUMB_QUALITIES = [0.8, 0.6, 0.45, 0.3, 0.2];

export interface PhotoBitmap {
  readonly width: number;
  readonly height: number;
  close(): void;
}

export interface PhotoPorts {
  decode(file: Blob): Promise<PhotoBitmap | null>;
  encode(bitmap: PhotoBitmap, width: number, height: number, type: string, quality?: number): Promise<Blob | null>;
}

export type PhotoPlan = 'resize' | 'original';

export interface PreparedPhoto {
  readonly body: Blob;
  readonly width?: number;
  readonly height?: number;
}

export function planPhoto(photo: { type: string; width: number; height: number; resize: boolean }): PhotoPlan {
  const wanted = photo.resize && RESIZABLE_TYPES.has(photo.type);
  return wanted && Math.max(photo.width, photo.height) > PHOTO_LONG_SIDE ? 'resize' : 'original';
}

function scaledTo(bitmap: PhotoBitmap, longSide: number): { width: number; height: number } {
  const factor = Math.min(1, longSide / Math.max(bitmap.width, bitmap.height));
  return { width: Math.max(1, Math.round(bitmap.width * factor)), height: Math.max(1, Math.round(bitmap.height * factor)) };
}

export async function preparePhoto(file: File, resize: boolean, ports: PhotoPorts): Promise<PreparedPhoto> {
  if (!resize || !RESIZABLE_TYPES.has(file.type)) return { body: file };
  const bitmap = await ports.decode(file);
  if (bitmap === null) return { body: file };
  const { width, height } = bitmap;
  if (planPhoto({ type: file.type, width, height, resize }) === 'original') {
    bitmap.close();
    return { body: file, width, height };
  }
  const size = scaledTo(bitmap, PHOTO_LONG_SIDE);
  const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  const body = await ports.encode(bitmap, size.width, size.height, type, type === 'image/jpeg' ? RESIZE_QUALITY : undefined);
  bitmap.close();
  return body === null ? { body: file, width, height } : { body, width: size.width, height: size.height };
}

async function base64Of(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

export async function makeThumb(file: Blob, ports: PhotoPorts): Promise<string | null> {
  const bitmap = await ports.decode(file);
  if (bitmap === null) return null;
  const size = scaledTo(bitmap, THUMB_LONG_SIDE);
  let thumb: Blob | null = null;
  for (const quality of THUMB_QUALITIES) {
    const encoded = await ports.encode(bitmap, size.width, size.height, 'image/jpeg', quality);
    if (encoded !== null && encoded.size <= THUMB_BYTES_MAX) {
      thumb = encoded;
      break;
    }
  }
  bitmap.close();
  return thumb === null ? null : base64Of(thumb);
}

export function browserPhotoPorts(): PhotoPorts {
  return {
    decode: (file) => createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null),
    encode: (bitmap, width, height, type, quality) => new Promise((resolve) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (context === null) {
        resolve(null);
        return;
      }
      context.drawImage(bitmap as ImageBitmap, 0, 0, width, height);
      canvas.toBlob(resolve, type, quality);
    }),
  };
}
