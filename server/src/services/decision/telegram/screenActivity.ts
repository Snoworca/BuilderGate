// FR-DEC-024 AC-1 AC-2: whether the user uses a BuilderGate screen, from what the browsers report.
export const SCREEN_IN_USE_MS = 2 * 60_000;

export class ScreenActivity {
  private last = Number.NEGATIVE_INFINITY;

  constructor(private readonly now: () => number = Date.now) {}

  report(): void {
    this.last = this.now();
  }

  watching(): boolean {
    return this.now() - this.last < SCREEN_IN_USE_MS;
  }
}
