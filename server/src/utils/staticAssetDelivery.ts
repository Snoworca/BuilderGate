import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import compression from 'compression';
import express from 'express';

export const IMMUTABLE_ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';

// Vite's default output name: assets/[name]-[hash:8][ext], source maps beside it.
const HASHED_ASSET_NAME = /-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+(?:\.map)?$/;

// js, css, html, json (and .map, .webmanifest), svg, txt. Images, fonts and archives stay as they are.
const COMPRESSIBLE_CONTENT_TYPE = /^\s*(?:text\/(?:html|css|javascript|plain)|application\/(?:javascript|json|manifest\+json)|image\/svg\+xml)\s*(?:;|$)/i;

/** @req PERF-BGSTAB-033 AC-2 */
export function isHashedAssetFile(publicDir: string, filePath: string): boolean {
  const relative = path.relative(publicDir, filePath).split(path.sep).join('/');
  return relative.startsWith('assets/') && !relative.slice('assets/'.length).includes('/')
    && HASHED_ASSET_NAME.test(relative);
}

/** @req PERF-BGSTAB-033 AC-1 AC-4 */
export function isCompressibleStaticResponse(_req: IncomingMessage, res: ServerResponse): boolean {
  const contentType = res.getHeader('Content-Type');
  return typeof contentType === 'string' && COMPRESSIBLE_CONTENT_TYPE.test(contentType);
}

/**
 * @req PERF-BGSTAB-033 AC-1 AC-4
 * Mounted only in front of the web files, after every API route, so API and WebSocket traffic never pass through it.
 */
export function createStaticCompression(): express.RequestHandler {
  return compression({ filter: isCompressibleStaticResponse });
}

/** @req PERF-BGSTAB-033 AC-2 AC-3 */
export function createStaticFileHandler(publicDir: string): express.RequestHandler {
  return express.static(publicDir, {
    index: false,
    fallthrough: true,
    setHeaders(res, filePath) {
      // AC-3: everything else keeps send's default `public, max-age=0`.
      if (isHashedAssetFile(publicDir, filePath)) res.setHeader('Cache-Control', IMMUTABLE_ASSET_CACHE_CONTROL);
    },
  });
}
