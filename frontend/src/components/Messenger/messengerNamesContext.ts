// FR-MSG-021: the names this server shows, and the opener of the rename dialog, for every messenger view.
// @req FR-MSG-021 AC-1 AC-2
import { createContext, useContext } from 'react';
import { NO_LABELS, personDisplayName, roomDisplayName, type MessengerLabels } from './messengerNames.ts';

export type RenameTarget =
  | { kind: 'room'; id: string; original: string }
  | { kind: 'person'; node: string };

export interface MessengerNames {
  labels: MessengerLabels;
  room: (id: string, name: string) => string;
  person: (node: string) => string;
  rename: (target: RenameTarget) => void;
}

export function messengerNames(labels: MessengerLabels, rename: (target: RenameTarget) => void): MessengerNames {
  return {
    labels,
    room: (id, name) => roomDisplayName(labels, id, name),
    person: (node) => personDisplayName(labels, node),
    rename,
  };
}

const MessengerNamesContext = createContext<MessengerNames>(messengerNames(NO_LABELS, () => undefined));

export const MessengerNamesProvider = MessengerNamesContext.Provider;

export function useMessengerNames(): MessengerNames {
  return useContext(MessengerNamesContext);
}
