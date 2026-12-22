// A to-do title: shown with its links, and the field it is written in.
// @req FR-TODO-011
import { useId, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { t } from '../../i18n/i18n.ts';
import { fitTextarea } from './fitTextarea.ts';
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

/**
 * Titles over the limit whose field went away with the row or the panel it was in; the field takes its
 * title back when it shows again. A shorter one was saved on leaving.
 */
const overlongTitles = new Map<string, string>();

const isOverlong = (value: string) => value.trim().length > TODO_TITLE_MAX;
const onOneLine = (text: string) => text.replace(/\s*[\r\n]+\s*/gu, ' ');
/** Safari ends an IME composition before the Enter that ended it, and marks that Enter with 229. */
const IME_KEY_CODE = 229;

interface TodoTitleFieldProps {
  /** What is written here; one field for each at a time. */
  subject: string;
  initial: string;
  className: string;
  label: string;
  placeholder?: string;
  /** Enter, or leaving the field, with a title that can be saved (trimmed; may be empty). */
  onSubmit: (title: string, by: 'enter' | 'blur') => void;
  onCancel: () => void;
}

/**
 * Wraps and grows, but holds one line of text. A title over the limit is neither cut nor sent: the
 * field stays, with the reason under it.
 */
// @req FR-TODO-007 AC-5 FR-TODO-011 AC-6
export function TodoTitleField({ subject, initial, className, label, placeholder, onSubmit, onCancel }: TodoTitleFieldProps) {
  const [value, setValue] = useState(() => overlongTitles.get(subject) ?? initial);
  /** Said on the way out, not while the user is still typing. */
  const [refused, setRefused] = useState(() => overlongTitles.has(subject));
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const problemId = useId();
  const title = value.trim();
  const tooLong = isOverlong(value);
  useLayoutEffect(() => {
    if (areaRef.current) fitTextarea(areaRef.current);
  }, [value]);
  useLayoutEffect(() => {
    const area = areaRef.current;
    area?.setSelectionRange(area.value.length, area.value.length);
  }, []);
  const submit = (by: 'enter' | 'blur') => {
    if (tooLong) setRefused(true);
    else onSubmit(title, by);
  };
  const onChange = ({ target }: ChangeEvent<HTMLTextAreaElement>) => {
    if (/[\r\n]/u.test(target.value)) {
      const caret = onOneLine(target.value.slice(0, target.selectionEnd)).length;
      target.value = onOneLine(target.value);
      target.setSelectionRange(caret, caret);
    }
    setValue(target.value);
    if (isOverlong(target.value)) {
      overlongTitles.set(subject, target.value);
    } else {
      overlongTitles.delete(subject);
      setRefused(false);
    }
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === IME_KEY_CODE) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      submit('enter');
    }
    if (event.key === 'Escape') {
      overlongTitles.delete(subject);
      onCancel();
    }
  };
  const problem = refused && tooLong;
  return (
    <span className="todo-title-field">
      <textarea
        ref={areaRef}
        rows={1}
        className={className}
        autoFocus
        value={value}
        placeholder={placeholder}
        aria-label={label}
        aria-invalid={problem || undefined}
        aria-describedby={problem ? problemId : undefined}
        onClick={(event) => event.stopPropagation()}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onBlur={() => submit('blur')}
      />
      {problem && <span className="todo-title-error" id={problemId} role="alert">{t('todo.titleTooLong', { max: TODO_TITLE_MAX, count: title.length })}</span>}
    </span>
  );
}
