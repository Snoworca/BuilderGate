// @req FR-UIDS-022 AC-2
// The header's one session button opens this menu. Saving needs an AI session to save; restoring
// never does, which is why the button itself always stays pressable (FR-AITUI-018 AC-8's reason).
import type { ContextMenuActionItem } from '../ContextMenu/ContextMenu.tsx';
import { t } from '../../i18n/i18n.ts';

export function buildSessionMenuItems(input: {
  saveDisabled: boolean;
  onSave: () => void;
  onRestore: () => void;
}): ContextMenuActionItem[] {
  return [
    {
      label: t('sessionSave.menu.save'),
      icon: 'save',
      disabled: input.saveDisabled,
      title: input.saveDisabled ? t('sessionSave.button.noSessions') : undefined,
      onClick: input.onSave,
    },
    {
      label: t('sessionSave.menu.restore'),
      icon: 'history',
      onClick: input.onRestore,
    },
  ];
}
