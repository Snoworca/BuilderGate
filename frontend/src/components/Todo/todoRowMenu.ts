// The right-click menus of the to-do panel (a row's actions, and the panel's own) and the delete question.
// @req FR-TODO-007 FR-TODO-010 FR-TODO-011
import type { ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import type { IconName } from '../common/iconGlyphs.ts';
import { t } from '../../i18n/i18n.ts';
import { canAddTodoChild, TODO_STATE_NAMES, TODO_STATES, todoStateOf, type TodoItem, type TodoMove, type TodoState } from './todoModel.ts';
import { TODO_PANEL_MAX_FONT_SIZE, TODO_PANEL_MIN_FONT_SIZE } from './todoPanelStore.ts';
import { todoPlainTitle } from './todoTitle.ts';

export interface TodoRowMenuActions {
  editDetail: () => void;
  editTitle: () => void;
  addSibling: () => void;
  addChild: () => void;
  move: (to: TodoMove) => void;
  setState: (state: TodoState) => void;
  remove: () => void;
}

export interface TodoRowMenuInput {
  item: TodoItem;
  depth: number;
  /** Null at either end of its siblings. */
  moveUp: TodoMove | null;
  moveDown: TodoMove | null;
  /** Set when the menu was opened on a link in the title. */
  link?: { open: () => void; copy: () => void } | null;
  actions: TodoRowMenuActions;
}

const STATE_ICONS = { open: 'todo-open', doing: 'todo-doing', done: 'todo-done' } as const satisfies Record<TodoState, IconName>;

/** FR-TODO-007 AC-6. */
export function todoRowMenuItems({ item, depth, moveUp, moveDown, link, actions }: TodoRowMenuInput): ContextMenuItem[] {
  // @req FR-TODO-011 AC-4
  const items: ContextMenuItem[] = link
    ? [
      { label: t('todo.link.open'), icon: 'external', onClick: link.open },
      { label: t('todo.link.copy'), icon: 'copy', onClick: link.copy },
      { separator: true },
    ]
    : [];
  items.push(
    // @req FR-TODO-010 AC-4
    { separator: true, heading: t('todo.state.heading') },
    ...TODO_STATES.map((state) => ({
      label: t(TODO_STATE_NAMES[state]), icon: STATE_ICONS[state], checked: state === todoStateOf(item), onClick: () => actions.setState(state),
    })),
    { separator: true },
    { label: item.detail ? t('todo.detail.edit') : t('todo.detail.add'), icon: 'document', onClick: actions.editDetail },
    { label: t('todo.editTitle'), icon: 'edit', onClick: actions.editTitle },
    { separator: true },
    { label: depth === 1 ? t('todo.addCategory') : t('todo.addSibling'), icon: 'add-sibling', onClick: actions.addSibling },
  );
  if (canAddTodoChild(depth)) items.push({ label: t('todo.addChild'), icon: 'add-child', onClick: actions.addChild });
  items.push(
    { separator: true },
    { label: t('todo.moveUp'), icon: 'arrow-up', disabled: !moveUp, onClick: () => { if (moveUp) actions.move(moveUp); } },
    { label: t('todo.moveDown'), icon: 'arrow-down', disabled: !moveDown, onClick: () => { if (moveDown) actions.move(moveDown); } },
    { separator: true },
    { label: t('todo.delete'), icon: 'trash', destructive: true, onClick: actions.remove },
  );
  return items;
}

export interface TodoPanelMenuInput {
  hideDone: boolean;
  fontSize: number;
  actions: { addCategory: () => void; toggleHideDone: () => void; fontLarger: () => void; fontSmaller: () => void };
}

/** FR-TODO-007 AC-7: right-click on the empty list or the header. */
export function todoPanelMenuItems({ hideDone, fontSize, actions }: TodoPanelMenuInput): ContextMenuItem[] {
  return [
    { label: t('todo.addCategory'), icon: 'plus', onClick: actions.addCategory },
    { label: hideDone ? t('todo.showDone') : t('todo.hideDone'), icon: 'check-circle', onClick: actions.toggleHideDone },
    { separator: true },
    { label: t('todo.fontLarger'), icon: 'text-larger', disabled: fontSize >= TODO_PANEL_MAX_FONT_SIZE, onClick: actions.fontLarger },
    { label: t('todo.fontSmaller'), icon: 'text-smaller', disabled: fontSize <= TODO_PANEL_MIN_FONT_SIZE, onClick: actions.fontSmaller },
  ];
}

/** FR-TODO-007 AC-8: the question the delete modal asks. */
export function todoDeleteMessage(item: TodoItem, descendants: number): string {
  const title = todoPlainTitle(item.title);
  return descendants > 0
    ? t('todo.deleteMessageWithChildren', { id: item.id, title, count: descendants })
    : t('todo.deleteMessage', { id: item.id, title });
}
