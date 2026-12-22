/** Counts calls per key in fixed windows of windowMs. */
export interface FixedWindowRateLimiter {
  /** Counts one call. 0 when it is allowed, else the whole seconds to wait. */
  take(key: string, limit: number): number;
}

// @req SEC-MCP-005 AC-7
export function createFixedWindowRateLimiter(options: { windowMs: number; now?: () => number }): FixedWindowRateLimiter {
  const now = options.now ?? Date.now;
  const windows = new Map<string, { startedAt: number; count: number }>();
  return {
    take(key, limit) {
      const at = now();
      const current = windows.get(key);
      if (!current || at - current.startedAt >= options.windowMs) {
        windows.set(key, { startedAt: at, count: 1 });
        return 0;
      }
      current.count += 1;
      return current.count > limit ? Math.ceil((current.startedAt + options.windowMs - at) / 1000) : 0;
    },
  };
}
