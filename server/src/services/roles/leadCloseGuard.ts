// SEC-MEM-003 AC-7/AC-8: buildergate.session.close_self answers at once and closes a moment later. The lead
// check is made again at that moment, because the session may have been registered as the lead since.

/** Runs close unless sessionKey is the lead now. */
export function closeUnlessLead(sessionKey: string, leadSessionKey: () => string | null, close: () => unknown): 'closed' | 'lead-protected' {
  if (leadSessionKey() === sessionKey) return 'lead-protected';
  close();
  return 'closed';
}
