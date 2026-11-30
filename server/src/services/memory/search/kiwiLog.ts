// #300 review L-10: what the Kiwi WASM prints. The cong model prints a quantization notice every time
// it loads in WASM (expected, CON-MEM-004 Rationale); anything else is worth a log line.
const KNOWN_NOTICE = /^Quantization is not supported for ArchType::none\b/;

/** The line to log for a Kiwi message, or null to drop it. */
export function kiwiLogLine(text: string): string | null {
  const message = text.trim();
  if (!message || KNOWN_NOTICE.test(message)) return null;
  return `[MemorySearch] Kiwi: ${message}`;
}
