// The project field: free text with the projects there are below it, and a new one when no project has the name.
// @req FR-SBOARD-015 AC-3
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { activeLanguage, t, tn } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon.tsx';
import { TextInput } from '../ui';
import type { Project } from './sessionMetaTypes.ts';

interface Props {
  id: string;
  value: string;
  projects: readonly Project[];
  placeholder: string;
  readOnly: boolean;
  invalid: boolean;
  describedBy: string | undefined;
  onChange: (name: string) => void;
}

/** Two names the server takes for the same project. */
const nameKey = (name: string) => name.trim().normalize('NFC').toLocaleLowerCase('en');

export function ProjectCombobox({ id, value, projects, placeholder, readOnly, invalid, describedBy, onChange }: Props) {
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // Before anything is typed every project is offered: the present name would filter the others out.
  const [shown, setShown] = useState<'none' | 'all' | 'matching'>('none');
  const [active, setActive] = useState(-1);
  useEffect(() => { listRef.current?.children[active]?.scrollIntoView?.({ block: 'nearest' }); }, [active]);

  const typed = nameKey(value);
  const found = [...projects]
    .filter(({ name }) => shown === 'all' || nameKey(name).includes(typed))
    .sort((a, b) => a.name.localeCompare(b.name, activeLanguage()));
  const isNew = shown === 'matching' && typed !== '' && !projects.some(({ name }) => nameKey(name) === typed);
  const names = [...found.map(({ name }) => name), ...(isNew ? [value.trim()] : [])];
  const open = shown !== 'none' && !readOnly && names.length > 0;

  // Before the window around it: a modal one takes Escape at the document.
  useEffect(() => {
    const view = rootRef.current?.ownerDocument.defaultView;
    if (!open || !view) return undefined;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setShown('none');
      setActive(-1);
    };
    view.addEventListener('keydown', onEscape, true);
    return () => view.removeEventListener('keydown', onEscape, true);
  }, [open]);

  const show = (next: typeof shown) => { setShown(next); setActive(-1); };
  const pick = (name: string) => { onChange(name); show('none'); };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) { show('all'); return; }
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((current) => (current < 0 ? (step > 0 ? 0 : names.length - 1) : (current + step + names.length) % names.length));
    } else if (event.key === 'Enter' && open && active >= 0) {
      event.preventDefault();
      pick(names[active]);
    }
  };

  const option = (index: number) => ({
    id: `${listId}-${index}`,
    role: 'option' as const,
    'aria-selected': index === active,
    onClick: () => pick(names[index]),
  });
  return (
    <div ref={rootRef} className="project-combobox">
      <TextInput
        id={id}
        role="combobox"
        autoComplete="off"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        value={value}
        placeholder={placeholder}
        readOnly={readOnly}
        onFocus={() => show('all')}
        onBlur={() => show('none')}
        onChange={(event) => { onChange(event.target.value); show('matching'); }}
        onKeyDown={onKeyDown}
      />
      {open && (
        // A press must not take the focus, which would close the list before the click.
        <ul ref={listRef} id={listId} role="listbox" aria-label={t('sessionMeta.field.project')} className="project-combobox-list" onMouseDown={(event) => event.preventDefault()}>
          {found.map((project, index) => (
            <li key={project.id} {...option(index)}>
              <span className="project-combobox-name">{project.name}</span>
              <span className="project-combobox-count">{tn('sessionMeta.project.sessions', project.openSessions)}</span>
            </li>
          ))}
          {isNew && (
            <li key="new" {...option(found.length)}>
              <Icon name="plus" size={14} />
              <span className="project-combobox-name">{t('sessionMeta.project.create', { name: value.trim() })}</span>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
