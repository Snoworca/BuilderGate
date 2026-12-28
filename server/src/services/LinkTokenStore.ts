// SEC-BGSTAB-008 AC-7: what the stores of links that work without a login token share. Whoever holds such
// a link needs no login, so a password change has to end the links as well.
import { AppError, ErrorCode } from '../utils/errors.js';

export abstract class LinkTokenStore<Issue extends unknown[], Entry> {
  protected readonly entries = new Map<string, Entry>();
  /** How often clear() ran. */
  private clearCount = 0;

  abstract issue(...what: Issue): string;

  /**
   * For a route that looks something up before it issues: call it first, and issue with what it returns.
   * That throws when clear() ran in between, because the login of the request ended meanwhile.
   * @req SEC-BGSTAB-008 AC-7
   */
  beginIssue(): (...what: Issue) => string {
    const startedAt = this.clearCount;
    return (...what) => {
      if (this.clearCount !== startedAt) throw new AppError(ErrorCode.INVALID_TOKEN);
      return this.issue(...what);
    };
  }

  /** SEC-BGSTAB-008 AC-7: a password change revokes them all. */
  clear(): void {
    this.entries.clear();
    this.clearCount += 1;
  }
}
