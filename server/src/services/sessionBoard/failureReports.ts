// FR-SBOARD-001 AC-6: the failures agents reported. A tab keeps its last reported status for good, also after the user
// gave it new work, so a report is kept here from the moment it comes until the session works again.
export class FailureReports {
  private readonly reports = new Map<string, { detail: string; shown: boolean }>();

  report(sessionKey: string, detail: string): void {
    this.reports.set(sessionKey, { detail, shown: false });
  }

  withdraw(sessionKey: string): void {
    this.reports.delete(sessionKey);
  }

  // @req FR-SBOARD-001 AC-6
  /** What the session reported, or null. Output of the very turn that reported it does not end the report. */
  current(sessionKey: string, running: boolean): string | null {
    const report = this.reports.get(sessionKey);
    if (!report) return null;
    if (running && report.shown) {
      this.reports.delete(sessionKey);
      return null;
    }
    if (!running) report.shown = true;
    return report.detail;
  }

  keepOnly(sessionKeys: ReadonlySet<string>): void {
    for (const key of this.reports.keys()) if (!sessionKeys.has(key)) this.reports.delete(key);
  }
}
