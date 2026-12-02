// DR-DEC-001: the request documents. Each request body is kept exactly as uploaded in
// data/decisions/<id>/request.json; the database holds its path and hash, never the item text.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface StoredDecisionDocument {
  /** Absolute path of the written file. */
  path: string;
  /** sha256 (hex) of the written bytes. */
  hash: string;
}

/** The decision module's boundary to the request documents; tests pass their own (FR-DEC-001 AC-2). */
export interface DecisionDocumentStore {
  hasRequest(id: string): boolean;
  /** Creates the document; never overwrites one that exists. */
  writeRequest(id: string, body: string): StoredDecisionDocument;
  readRequest(id: string): string;
}

/** sha256 (hex) of the body's UTF-8 bytes: the one rule for doc_hash and for duplicate detection (FR-DEC-001 AC-6). */
export function decisionBodyHash(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

/** False when the body holds a lone surrogate, which becomes U+FFFD in UTF-8 and so could not be read back as uploaded. */
export function isWellFormedUnicode(body: string): boolean {
  return Buffer.from(body, 'utf8').toString('utf8') === body;
}

// Only server-made ids reach the file system, so no id can name a path outside the documents folder.
const DECISION_ID_PATTERN = /^DR-\d{4,}$/;

// @req DR-DEC-001 AC-4
export function createDecisionDocumentStore(directory: string): DecisionDocumentStore {
  const root = path.resolve(directory);
  const requestFile = (id: string): string => {
    if (!DECISION_ID_PATTERN.test(id)) throw new Error(`not a decision request id: ${JSON.stringify(id)}`);
    return path.join(root, id, 'request.json');
  };
  return {
    hasRequest(id) {
      return fs.existsSync(requestFile(id));
    },
    writeRequest(id, body) {
      const file = requestFile(id);
      if (!isWellFormedUnicode(body)) throw new Error(`the body of ${id} is not well-formed Unicode`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body, { encoding: 'utf8', flag: 'wx' });
      return { path: file, hash: decisionBodyHash(body) };
    },
    readRequest(id) {
      return fs.readFileSync(requestFile(id), 'utf8');
    },
  };
}
