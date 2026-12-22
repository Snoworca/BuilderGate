// A to-do title: shown with its links, and the field it is written in.
// @req FR-TODO-011
import { useId, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { t } from '../../i18n/i18n.ts';
import { TODO_TITLE_MAX } from './todoModel.ts';
import { todoTitleParts } from './todoTitle.ts';

export function TodoTitleText({ title }: { title: string }) {
  return todoTitleParts(title).map(({ text, href }, index) => (href === undefined
    ? text
    : (
      // @req FR-TODO-011 AC-3: not draggable itself, so dragging it drags the row.
      <a key={index} className="todo-link" href={href} target="_blank" rel="noopener noreferrer" title={href} draggable={false} onClick={(event) => event.stopPropagation()}>
        {text}
      </a>
    )));
}

interface TodoTitleFieldProps {
  initial: string;
  className: string;
  label: string;
  placeholder?: string;
  /** Enter, or leaving the field, with a title that can be saved (trimmed; may be empty). */
  onSubmit: (title: string, by: 'enter' | 'blur') => void;
  onCancel: () => void;
}

/** A title over the limit is neither cut nor sent: the field stays, with the reason under it. */
// @req FR-TODO-011 AC-6
export function TodoTitleField({ initial, className, label, placeholder, onSubmit, onCancel }: TodoTitleFieldProps) {
  const [value, setValue] = useState(initial);
  /** Said on the way out, not while the user is still typing. */
  const [refused, setRefused] = useState(false);
  const problemId = useId();
  const title = value.trim();
  const tooLong = title.length > TODO_TITLE_MAX;
  const submit = (by: 'enter' | 'blur') => {
    if (tooLong) setRefused(true);
    else onSubmit(title, by);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') submit('enter');
    if (event.key === 'Escape') onCancel();
  };
  const problem = refused && tooLong;
  return (
    <span className="todo-title-field">
      <input
        className={className}
        autoFocus
        value={value}
        placeholder={placeholder}
        aria-label={label}
        aria-invalid={problem || undefined}
        aria-describedby={problem ? problemId : undefined}
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => { setValue(event.target.value); if (event.target.value.trim().length <= TODO_TITLE_MAX) setRefused(false); }}
        onKeyDown={onKeyDown}
        onBlur={() => submit('blur')}
      />
      {problem && <span className="todo-title-error" id={problemId} role="alert">{t('todo.titleTooLong', { max: TODO_TITLE_MAX, count: title.length })}</span>}
    </span>
  );
}
