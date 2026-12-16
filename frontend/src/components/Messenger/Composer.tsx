// The message box (mockups ①, ②): Enter sends, Shift+Enter breaks the line,
// `@` opens the picker, and the 받는 대상 row shows who will get it.
// @req FR-MSG-002 FR-MSG-003 FR-MSG-019 FR-MSG-025
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ClipboardEvent, KeyboardEvent } from 'react';
import { Icon } from '../common';
import { Button } from '../ui';
import { t, tn } from '../../i18n/i18n.ts';
import { removeMentionAt, type MentionRoom } from './mentions.ts';
import { canSendStaged } from './attachmentModel.ts';
import { AttachmentStaging, useAttachmentStaging } from './AttachmentStaging.tsx';
import type { PendingFile } from './messengerTypes.ts';
import { isImeEnter } from './messengerWindowModel.ts';
import { prependMention } from './messengerContextMenu.ts';
import {
  activeMentionQuery,
  applyPickerItem,
  buildPickerModel,
  movePickerSelection,
  recipientSummary,
  type PickerItem,
  type PickerSource,
} from './mentionPicker.ts';

interface ComposerProps {
  room: MentionRoom;
  picker: PickerSource;
  /** FR-MSG-033 AC-1: the room the staged files upload to. */
  roomId: string;
  /** Takes the message, its uploaded files and the mentions turned to cc; the room shows it as sending and reports a failure on its row (FR-MSG-025). */
  onSend: (text: string, files: PendingFile[], cc: string[]) => void;
  /** FR-MSG-033 AC-2: files dropped on the room; each new id stages them once. */
  dropped?: { files: readonly File[]; id: number } | null;
  notice?: string | null;
  /** FR-MSG-019: a mention a menu asked for; each new id puts it in front of the text once. */
  insert?: { text: string; id: number } | null;
}

export function Composer({ room, roomId, picker, onSend, notice, insert = null, dropped = null }: ComposerProps) {
  const files = useAttachmentStaging(roomId);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState('');
  const [caret, setCaret] = useState(0);
  const [selection, setSelection] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  // @req FR-MSG-040 AC-3: the chips (by label) the sender turned to cc.
  const [ccLabels, setCcLabels] = useState<ReadonlySet<string>>(() => new Set());
  const areaRef = useRef<HTMLTextAreaElement>(null);

  const beforeCaret = value.slice(0, caret);
  const query = activeMentionQuery(beforeCaret);
  const model = query === null ? null : buildPickerModel(query.query, picker);
  const pickerOpen = query !== null && model !== null && dismissedAt !== beforeCaret;
  const items = pickerOpen && model ? model.items : [];
  const current = Math.min(selection, Math.max(items.length - 1, 0));
  const summary = useMemo(() => recipientSummary(value, room), [value, room]);
  const blocked = summary.missing.length > 0 || summary.ambiguous.length > 0;
  // @req FR-MSG-040 AC-3: a mention gone from the text takes its cc mark with it, so typing it again starts as "to".
  useEffect(() => {
    const live = new Set(summary.chips.map((chip) => chip.label));
    setCcLabels((before) => ([...before].every((label) => live.has(label)) ? before : new Set([...before].filter((label) => live.has(label)))));
  }, [summary]);
  // @req FR-MSG-033 AC-7: text or a file, and every staged file uploaded.
  const canSend = canSendStaged(value, files.staged) && !blocked;

  const syncCaret = () => setCaret(areaRef.current?.selectionStart ?? value.length);

  const setText = (next: string, nextCaret: number) => {
    setValue(next);
    setCaret(nextCaret);
    setSelection(0);
    // @req FR-MSG-022 AC-7: the frame of the window the composer is in; a main tab that is covered gets none.
    (areaRef.current?.ownerDocument.defaultView ?? window).requestAnimationFrame(() => {
      const area = areaRef.current;
      if (!area) return;
      area.focus();
      area.selectionStart = nextCaret;
      area.selectionEnd = nextCaret;
    });
  };

  // A request made before this composer existed (another room) is not applied to it.
  const appliedInsertRef = useRef(insert?.id);
  // Reads the latest text without making each keystroke re-run the effect.
  const applyInsert = useEffectEvent((mention: string) => {
    const next = prependMention(value, mention);
    setText(next.value, next.caret);
  });
  useEffect(() => {
    if (insert === null || insert.id === appliedInsertRef.current) return;
    appliedInsertRef.current = insert.id;
    applyInsert(insert.text);
  }, [insert]);

  // @req FR-MSG-033 AC-2
  const appliedDropRef = useRef(dropped?.id);
  const stageDropped = useEffectEvent((list: readonly File[]) => { void files.add(list); });
  useEffect(() => {
    if (dropped === null || dropped.id === appliedDropRef.current) return;
    appliedDropRef.current = dropped.id;
    stageDropped(dropped.files);
  }, [dropped]);

  // @req FR-MSG-033 AC-3
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    // @req FR-MSG-033 AC-3: copied text pastes as text; only a paste without text stages its files.
    if ((event.clipboardData?.getData('text/plain') ?? '') !== '') return;
    const pasted = Array.from(event.clipboardData?.files ?? []);
    if (pasted.length === 0) return;
    event.preventDefault();
    void files.add(pasted);
  };

  /** `personOnly`: the 「사람만 지정」 choice of a person row, `@name ` without `::`. */
  const choose = (item: PickerItem | undefined, personOnly = false) => {
    if (!item || query === null) return;
    const insert = personOnly && item.personInsert !== undefined ? item.personInsert : item.insert;
    const result = applyPickerItem(value, caret, { start: query.start, insert });
    setText(result.value, result.caret);
  };

  // @req FR-MSG-025 AC-2: the box is empty on screen and keeps the focus before the request starts; no answer is awaited.
  const send = () => {
    if (!canSend) return;
    const text = value.trim();
    const sent = files.take();
    const cc = summary.chips.filter((chip) => ccLabels.has(chip.label)).map((chip) => chip.raw);
    flushSync(() => { setText('', 0); setCcLabels(new Set()); });
    areaRef.current?.focus();
    onSend(text, sent, cc);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeEnter({ isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) return;
    if (pickerOpen && items.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setSelection(movePickerSelection(current, items.length, event.key === 'ArrowDown' ? 1 : -1));
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        choose(items[current], event.key === 'Enter' && event.shiftKey);
        return;
      }
    }
    if (pickerOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setDismissedAt(beforeCaret);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  };

  return (
    <div className="msgr-composer">
      {pickerOpen && model && (
        <div className="msgr-picker" role="listbox" aria-label={t('messenger.picker.label')}>
          {model.crumb !== null && (
            <div className="msgr-crumb"><span>@{model.crumb}::</span><span className="msgr-faint">{t('messenger.picker.crumb')}</span></div>
          )}
          {items.length === 0 && <div className="msgr-pk is-disabled">{t('messenger.picker.none')}</div>}
          {items.map((item, index) => {
            const heading = item.section === 'people' && (index === 0 || items[index - 1].section !== 'people')
              ? 'messenger.picker.people'
              : item.section === 'mine' && (index === 0 || items[index - 1].section !== 'mine') ? 'messenger.picker.mine' : null;
            return (
              <div key={`${item.section}:${item.insert}`}>
                {heading !== null && <div className="msgr-pk-sec">{t(heading)}</div>}
                <div
                  role="option"
                  aria-selected={index === current}
                  className={`msgr-pk${index === current ? ' is-selected' : ''}${item.disabled ? ' is-disabled' : ''}`}
                  onMouseDown={(event) => { event.preventDefault(); choose(item); }}
                >
                  {item.section === 'people'
                    ? <span className="msgr-pk-ic msgr-av-human">{Array.from(item.label)[0]}</span>
                    : <span className={`msgr-pk-ic msgr-pk-term${item.section === 'remote' ? ' is-remote' : ''}`}><Icon name="terminal" size={12} /></span>}
                  <span className={item.section === 'people' ? 'msgr-pk-name is-person' : 'msgr-pk-name'}>
                    <Highlight text={item.label} filter={model.filter} />
                    {item.hint !== undefined && <span className="msgr-faint msgr-name-hint">{item.hint}</span>}
                  </span>
                  <span className="msgr-pk-sub">
                    {item.section === 'people'
                      ? (item.disabled ? t('messenger.picker.offline') : tn('messenger.picker.sessionCount', item.sessionCount ?? 0))
                      : item.status ?? ''}
                  </span>
                  {item.personInsert !== undefined && (
                    <button
                      type="button"
                      className="msgr-pk-person"
                      title={t('messenger.picker.personOnlyHint')}
                      onMouseDown={(event) => { event.preventDefault(); event.stopPropagation(); choose(item, true); }}
                    >
                      {t('messenger.picker.personOnly')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
      <div className="msgr-to-row">
        <span>{t('messenger.composer.to')}</span>
        {summary.kind === 'blocked'
          ? <span className="msgr-err msgr-err-inline">{t('messenger.composer.toBlocked')}</span>
          : summary.chips.length === 0
          ? <span className="msgr-faint">{t('messenger.composer.toRoom', { count: summary.sessions })}</span>
          : (
            <>
              {summary.chips.map((chip) => {
                const isCc = ccLabels.has(chip.label);
                return (
                <span key={chip.index} className={`msgr-chip${isCc ? ' is-cc' : ''}`}>
                  <button
                    type="button"
                    className="msgr-chip-mode"
                    aria-pressed={isCc}
                    title={t('messenger.composer.ccToggle')}
                    onClick={() => setCcLabels((before) => {
                      const next = new Set(before);
                      if (isCc) next.delete(chip.label);
                      else next.add(chip.label);
                      return next;
                    })}
                  >
                    {isCc && <span className="msgr-chip-cc">{t('messenger.composer.ccTag')}</span>}
                    @{chip.label}
                  </button>
                  <button
                    type="button"
                    aria-label={t('messenger.composer.removeTarget')}
                    onClick={() => {
                      setCcLabels((before) => { const next = new Set(before); next.delete(chip.label); return next; });
                      setText(removeMentionAt(value, chip.index), Math.min(caret, value.length));
                    }}
                  ><Icon name="close" size={12} /></button>
                </span>
                );
              })}
              <span className="msgr-faint">{`1:${summary.chips.length}`}</span>
            </>
          )}
      </div>
      {summary.missing.length > 0 && <div className="msgr-err">{t('messenger.composer.missing', { names: summary.missing.join(', ') })}</div>}
      {summary.ambiguous.length > 0 && <div className="msgr-err">{t('messenger.composer.ambiguous', { names: summary.ambiguous.join(', ') })}</div>}
      {notice && <div className="msgr-note">{notice}</div>}
      <AttachmentStaging control={files} />
      <div className="msgr-inbox">
        {/* @req FR-MSG-033 AC-1: the system picker; on a phone it offers the camera and photos. */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const chosen = Array.from(event.target.files ?? []);
            event.target.value = '';
            void files.add(chosen);
          }}
        />
        <button
          type="button"
          className="msgr-att-add"
          aria-label={t('messenger.attachment.add')}
          title={t('messenger.attachment.add')}
          onClick={() => fileInputRef.current?.click()}
        ><Icon name="plus" size={14} /></button>
        <textarea
          ref={areaRef}
          className="msgr-ta"
          rows={1}
          value={value}
          aria-label={t('messenger.composer.label')}
          placeholder={t('messenger.composer.placeholder')}
          onChange={(event) => { setValue(event.target.value); setCaret(event.target.selectionStart); setSelection(0); }}
          onSelect={syncCaret}
          onClick={syncCaret}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        <Button variant="primary" size="md" disabled={!canSend} onClick={send}>{t('messenger.composer.send')}</Button>
      </div>
      <div className="msgr-hintline">
        {pickerOpen
          ? <><kbd>↑</kbd><kbd>↓</kbd> {t('messenger.picker.hintChoose')} · <kbd>Enter</kbd>/<kbd>Tab</kbd> {t('messenger.picker.hintInsert')} · <kbd>Shift</kbd>+<kbd>Enter</kbd> {t('messenger.picker.personOnly')} · <kbd>Esc</kbd> {t('messenger.picker.hintClose')}</>
          : <><kbd>Enter</kbd> {t('messenger.composer.hintSend')} · <kbd>Shift</kbd>+<kbd>Enter</kbd> {t('messenger.composer.hintNewline')} · {t('messenger.composer.hintRoom')}</>}
      </div>
    </div>
  );
}

function Highlight({ text, filter }: { text: string; filter: string }) {
  const at = filter === '' ? -1 : text.toLowerCase().indexOf(filter.toLowerCase());
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<mark>{text.slice(at, at + filter.length)}</mark>{text.slice(at + filter.length)}</>;
}
