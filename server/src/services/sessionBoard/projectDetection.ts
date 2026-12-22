// FR-SBOARD-017: looks up the repository of the folder a session is in and hands it to the desk.
import { answerWithin } from '../../utils/answerWithin.js';
import { sharedWslPathConverter } from '../../utils/wslPathConverter.js';
import { readRepository, type FoundRepository } from './projectRepository.js';

const READ_LIMIT_MS = 1_000;

export interface ProjectDetectionDeps {
  assign: (sessionKey: string, repository: FoundRepository) => void;
  toHostPath?: (cwd: string) => Promise<string>;
  read?: (hostCwd: string) => Promise<FoundRepository | null>;
}

export interface ProjectDetection {
  look(sessionKey: string, cwd: string): Promise<void>;
  stop(): void;
}

// @req FR-SBOARD-017 AC-1 AC-4
export function createProjectDetection(deps: ProjectDetectionDeps): ProjectDetection {
  const { assign, toHostPath = sharedWslPathConverter } = deps;
  const read = deps.read ?? ((hostCwd: string) => readRepository(hostCwd, toHostPath));
  /** The look each session waits for; one that is overtaken by a later folder is dropped. */
  const awaited = new Map<string, symbol>();
  let stopped = false;
  return {
    look: async (sessionKey, cwd) => {
      const turn = Symbol(sessionKey);
      awaited.set(sessionKey, turn);
      // Outside the limit: the first wsl.exe of a start takes seconds and has a limit of its own.
      const hostCwd = await toHostPath(cwd);
      const repository = await answerWithin(read(hostCwd), READ_LIMIT_MS);
      if (stopped || awaited.get(sessionKey) !== turn) return;
      awaited.delete(sessionKey);
      if (!repository) return;
      try {
        assign(sessionKey, repository);
      } catch (error) {
        console.warn('[SessionBoard] could not store the project of a repository:', error);
      }
    },
    stop: () => {
      stopped = true;
    },
  };
}
