// FR-MEM-013 / FR-MEM-014: the role registry for every session row. A context so MetadataRow can read
// it in the grid tile and the tab view without every layer between App and the row passing it on.
import { createContext, useContext } from 'react';
import { roleOfSession } from './roleModel.ts';
import type { RoleSnapshot, SessionRole } from './roleTypes.ts';

export const SessionRolesContext = createContext<RoleSnapshot | null>(null);

/** The role the session with this key holds now, or null. @req FR-MEM-013 AC-4 */
export function useSessionRole(sessionKey: string | undefined): SessionRole | null {
  return roleOfSession(useContext(SessionRolesContext), sessionKey);
}
