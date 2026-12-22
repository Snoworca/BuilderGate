// The mark at the left of a to-do row: it shows the entry's state and a press moves it to the next one.
// A checkbox for an item, a circle for a category, whose ring is the share of its done entries.
// @req FR-TODO-010 AC-3 AC-4 FR-TODO-003 AC-11 AC-12
import { t } from '../../i18n/i18n.ts';
import { nextTodoState, TODO_STATE_NAMES, type TodoState } from './todoModel.ts';
import { todoRingShare } from './todoTree.ts';

/** A triangle on a 12x12 grid: in progress, wherever that is said. */
const DOING_PATH = 'M2.9 1.9a.7.7 0 0 1 1.06-.6l6 4.1a.7.7 0 0 1 0 1.2l-6 4.1a.7.7 0 0 1-1.06-.6z';

interface TodoStateButtonProps {
  id: number;
  state: TodoState;
  /** Set on a category. */
  progress: { done: number; total: number } | null;
  onChange: (state: TodoState) => void;
}

export function TodoStateButton({ id, state, progress, onChange }: TodoStateButtonProps) {
  const next = nextTodoState(state);
  const name = t(TODO_STATE_NAMES[state]);
  return (
    <button
      type="button"
      className={`${progress ? 'todo-status' : 'todo-check'} is-${state}`}
      data-todo-anchor={id}
      aria-label={t('todo.state.name', { state: name })}
      title={t('todo.state.press', { state: name, next: t(TODO_STATE_NAMES[next]) })}
      onClick={(event) => { event.stopPropagation(); onChange(next); }}
    >
      {progress
        ? (
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {state === 'done'
              ? (<><circle className="todo-status__disc" cx="12" cy="12" r="11" /><path className="todo-status__check" d="M7 12.5l3.2 3.2L17 9" /></>)
              : (
                <>
                  <circle className="todo-status__rim" cx="12" cy="12" r="10" />
                  <circle className="todo-status__share" cx="12" cy="12" r="10" pathLength={100} strokeDasharray={`${todoRingShare(progress)} 100`} transform="rotate(-90 12 12)" />
                  {state === 'doing' && <path className="todo-mark" d={DOING_PATH} transform="translate(6.2 6)" />}
                </>
              )}
          </svg>
        )
        : state === 'doing' && <TodoDoingMark />}
    </button>
  );
}

function TodoDoingMark() {
  return <svg viewBox="0 0 12 12" aria-hidden="true"><path className="todo-mark" d={DOING_PATH} /></svg>;
}

/** FR-TODO-010 AC-6: beside the count of the entries a fold hides. */
export function TodoDoingUnder({ count, label }: { count: number; label: string }) {
  return (
    <span className="todo-row__under" role="img" aria-label={label} title={label}>
      <span className="todo-check is-doing" aria-hidden="true"><TodoDoingMark /></span>
      {count}
    </span>
  );
}
