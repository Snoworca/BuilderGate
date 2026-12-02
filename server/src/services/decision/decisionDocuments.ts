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
      const bytes = Buffer.from(body, 'utf8');
      // A lone surrogate becomes U+FFFD in UTF-8, so such a body could not be read back as uploaded.
      if (bytes.toString('utf8') !== body) throw new Error(`the body of ${id} is not well-formed Unicode`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes, { flag: 'wx' });
      return { path: file, hash: createHash('sha256').update(bytes).digest('hex') };
    },
    readRequest(id) {
      return fs.readFileSync(requestFile(id), 'utf8');
    },
  };
}
