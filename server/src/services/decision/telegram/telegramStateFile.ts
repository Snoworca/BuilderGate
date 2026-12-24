// FR-DEC-024 AC-6, FR-TGS-002 AC-7: one JSON file with what a Telegram feature must know after a restart.
import fs from 'node:fs/promises';
import { publishStoreAtomically } from '../../../utils/atomicStoreWrite.js';

export class TelegramStateFile<State extends { version: 1 }> {
  state: State;
  private writing: Promise<void> = Promise.resolve();
  private written = '';

  constructor(private readonly file: string, private readonly empty: State, protected readonly log: (message: string) => void) {
    this.state = structuredClone(empty);
  }

  async load(): Promise<void> {
    try {
      this.state = { ...structuredClone(this.empty), ...JSON.parse(await fs.readFile(this.file, 'utf8')) as Partial<State>, version: 1 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`the settings file cannot be read; Telegram stays off: ${messageOf(error)}`);
    }
  }

  /** Written one after another, each with the state of its turn; the same state is not written twice. */
  save(): Promise<void> {
    const turn = this.writing.then(async () => {
      this.forgetOldest();
      const text = JSON.stringify(this.state, null, 2);
      if (text === this.written) return;
      await publishStoreAtomically(this.file, text, { ensureDirectory: true });
      this.written = text;
    });
    this.writing = turn.catch(() => {});
    return turn;
  }

  /** For what a feature does by itself: a failed write is logged and the feature goes on. */
  async keep(): Promise<void> {
    await this.save().catch((error) => this.log(`the state could not be written: ${messageOf(error)}`));
  }

  /** Called before every write, so the file does not grow for ever. */
  protected forgetOldest(): void {}
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
