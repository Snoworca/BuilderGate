// FR-DEC-003: one item card of the decision window — the question, its detail, the options as the
// agent wrote them, Write my own, Decide later below a divider, and the note to the agent.
// FR-DEC-014: an answer filled with the recommendation is marked, and in a long request a chosen card folds to one line.
// FR-DEC-012: the card ends with the item's questions and answers, and the question field with Explain more.
import { memo, useEffect, useId, useRef } from 'react';
import type { Ref } from 'react';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { Button, Chip } from '../ui';
import { DecisionExplanationThread, type DecisionExplainActions } from './DecisionExplanationThread.tsx';
import { DecisionMarkdown } from './DecisionMarkdown.tsx';
import type { DecisionReference } from './decisionReferences.ts';
import { useLimitedInput } from './useLimitedInput.ts';
import {
  canPick,
  canPickOther,
  codePointLength,
  DECISION_NOTE_MAX_CHARS,
  pickLater,
  pickOption,
  pickOther,
  type DecisionBodyChange,
  type DecisionChoice,
  type DecisionDocItem,
  type DecisionDocOption,
  type DecisionExplanationView,
  NO_EXPLANATIONS,
} from './decisionModel.ts';

export interface DecisionItemCardProps {
  item: DecisionDocItem;
  /** FR-DEC-004: the request's references, whose keys in the detail become chips. */
  references: readonly DecisionReference[];
  choice: DecisionChoice;
  readOnly: boolean;
  /** Shown on the card after Decide found it unanswered. */
  hint: string | null;
  onChange: (next: DecisionChoice) => void;
  cardRef: Ref<HTMLElement>;
  /** FR-DEC-014 AC-3: the card is folded to one line with its answer and Change. */
  collapsed?: boolean;
  /** The answer the folded line shows. */
  answerLine?: string;
  /** Change on the folded line: opens the card. */
  onExpand?: () => void;
  /** FR-DEC-012: the window's explanation actions; absent where the window offers no Explain more. */
  explain?: DecisionExplainActions;
  /** FR-DEC-012: this item's questions and answers, oldest first. */
  explanations?: readonly DecisionExplanationView[];
  /** FR-DEC-012 AC-13: the request still takes questions. */
  canExplain?: boolean;
  /** FR-DEC-023 AC-12: what the agent's revise changed in this item and its options. */
  changes?: readonly DecisionBodyChange[];
}

const NO_CHANGES: readonly DecisionBodyChange[] = Object.freeze([]);

// @req FR-DEC-023 AC-12
/** The label of each field a change line can name; the key of an unknown field is shown as it is. */
const CHANGE_FIELD_LABEL = {
  question: 'decision.revise.field.question',
  detail: 'decision.revise.field.detail',
  label: 'decision.revise.field.label',
  description: 'decision.revise.field.description',
  pros: 'decision.revise.field.pros',
  cons: 'decision.revise.field.cons',
  recommended: 'decision.revise.field.recommended',
  recommendReason: 'decision.revise.field.recommendReason',
  background: 'decision.revise.field.background',
} satisfies Record<string, MessageKey>;

// @req FR-DEC-023 AC-12
function changeValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return t('decision.revise.empty');
  if (typeof value === 'boolean') return value ? t('decision.revise.on') : t('decision.revise.off');
  if (Array.isArray(value)) return value.map(String).join(', ');
  return String(value);
}

// @req FR-DEC-023 AC-12
/** The badge beside a title that says what the agent's revise did to it. */
export function DecisionChangeMark({ change }: { change: DecisionBodyChange }) {
  const label = change.kind === 'removed' ? t('decision.revise.removed')
    : change.kind === 'edited' ? t('decision.revise.changed')
      : change.target === 'item' ? t('decision.revise.itemAdded') : t('decision.revise.optionAdded');
  return <span className="decision-change-mark" data-kind={change.kind}>{label}</span>;
}

// @req FR-DEC-023 AC-12
/** One before → after line for each field an edit changed. */
export function DecisionChangeLines({ change }: { change: DecisionBodyChange }) {
  if (change.kind !== 'edited' || change.before === null || change.after === null) return null;
  const { before, after } = change;
  return (
    <>
      {Object.keys(after).map((field) => (
        <p key={field} className="decision-diffline">
          <span className="decision-diffline-field">{field in CHANGE_FIELD_LABEL ? t(CHANGE_FIELD_LABEL[field as keyof typeof CHANGE_FIELD_LABEL]) : field}</span>
          <span className="decision-diffline-label">{t('decision.revise.before')}</span>
          <del className="decision-diffline-before">{changeValue(before[field])}</del>
          <span className="decision-diffline-arrow" aria-hidden="true">{'→'}</span>
          <ins className="decision-diffline-after">{changeValue(after[field])}</ins>
        </p>
      ))}
    </>
  );
}

// @req FR-DEC-023 AC-12
/** An option the agent's revise removed: shown struck through, with no control. */
function RemovedOptionRow({ change }: { change: DecisionBodyChange }) {
  const before = change.before ?? {};
  return (
    <div className="decision-option" data-option-key={change.optionKey} data-change="removed">
      <span className="decision-option-row">
        <span className="decision-option-body">
          <span className="decision-option-title">
            <span className="decision-option-key">{change.optionKey}</span>
            <span className="decision-option-label">{String(before.label ?? change.optionKey ?? '')}</span>
            <DecisionChangeMark change={change} />
          </span>
        </span>
      </span>
    </div>
  );
}

// @req FR-DEC-003 AC-3 AC-4
/** What kind of answer the item takes, drawn beside the question. */
function kindLabel(item: DecisionDocItem): string {
  if (item.type === 'text') return t('decision.item.kindText');
  if (item.type === 'single') return t('decision.item.kindSingle');
  return item.max === null ? t('decision.item.kindMultiple') : t('decision.item.kindMultipleMax', { max: item.max });
}

// @req FR-DEC-003 AC-3 AC-4 AC-6
/** One agent option: the whole row is the click target, a decline option looks like any other. */
// @req FR-DEC-023 AC-12
function OptionRow({ item, option, choice, readOnly, name, onChange, change }: {
  item: DecisionDocItem;
  option: DecisionDocOption;
  choice: DecisionChoice;
  readOnly: boolean;
  name: string;
  onChange: (next: DecisionChoice) => void;
  change?: DecisionBodyChange;
}) {
  const chosen = choice.selected.includes(option.key);
  return (
    <div className="decision-option" data-option-key={option.key} data-chosen={chosen ? 'true' : undefined} data-change={change?.kind}>
      <label className="decision-option-row">
        <input
          type={item.type === 'single' ? 'radio' : 'checkbox'}
          name={name}
          checked={chosen}
          disabled={readOnly || !canPick(item, choice, option.key)}
          onChange={() => onChange(pickOption(item, choice, option.key))}
        />
        <span className="decision-option-body">
          <span className="decision-option-title">
            <span className="decision-option-key">{option.key}</span>
            <span className="decision-option-label">{option.label}</span>
            {change !== undefined && <DecisionChangeMark change={change} />}
            {option.recommended && (
              <span className="decision-option-recommended">
                <Chip tone="accent">{t('decision.option.recommended')}</Chip>
                {option.recommendReason !== null && (
                  <span className="decision-option-reason">{t('decision.option.reason', { reason: option.recommendReason })}</span>
                )}
              </span>
            )}
          </span>
          {option.description !== null && <span className="decision-option-description">{option.description}</span>}
          {option.pros.length > 0 && (
            <span className="decision-option-pros">
              {option.pros.map((pro, index) => <span key={index} className="decision-option-pro">{`+ ${pro}`}</span>)}
            </span>
          )}
          {option.cons.length > 0 && (
            <span className="decision-option-cons">
              {option.cons.map((con, index) => <span key={index} className="decision-option-con">{`\u2212 ${con}`}</span>)}
            </span>
          )}
        </span>
      </label>
      {change !== undefined && <DecisionChangeLines change={change} />}
    </div>
  );
}

// @req FR-DEC-003 AC-3 AC-4 AC-5 AC-6
// @req FR-DEC-004 AC-1
/** Memoized: a change of another item does not draw this card again. */
// @req FR-DEC-014 AC-1 AC-3
// @req FR-DEC-012 AC-1 AC-7 AC-13
export const DecisionItemCard = memo(function DecisionItemCard({
  item, references, choice, readOnly, hint, onChange, cardRef, collapsed = false, answerLine = '', onExpand,
  explain, explanations = NO_EXPLANATIONS, canExplain = false, changes = NO_CHANGES,
}: DecisionItemCardProps) {
  const id = useId();
  const name = `decision-${id}`;
  const questionId = `${name}-question`;
  const otherInput = useRef<HTMLInputElement>(null);
  /** Set when the user chooses Write my own, so a reread that shows it chosen does not take the focus. */
  const focusOther = useRef(false);
  const textInput = useLimitedInput(choice.text, item.maxLength, (text) => onChange({ ...choice, text, later: false }));
  const noteInput = useLimitedInput(choice.note, DECISION_NOTE_MAX_CHARS, (note) => onChange({ ...choice, note }));

  // @req FR-DEC-003 AC-5 AC-10: choosing Write my own opens its field and moves there.
  useEffect(() => {
    if (choice.other && focusOther.current) otherInput.current?.focus();
    focusOther.current = false;
  }, [choice.other]);

  const laterIsRadio = item.type === 'single';
  const filled = choice.recommendedFill === true;
  const filledMark = filled ? <Chip tone="accent" className="decision-item-filled">{t('decision.item.recommendedFill')}</Chip> : null;
  // @req FR-DEC-023 AC-12: a card the revise touched is tinted, with its marks beside the title and its before → after lines.
  const itemChanges = changes.filter((change) => change.target === 'item');
  const changed = changes.length > 0 ? 'true' : undefined;
  const itemMarks = itemChanges.map((change) => <DecisionChangeMark key={change.kind} change={change} />);

  if (collapsed) {
    return (
      <article
        className="decision-item decision-item-collapsed"
        data-decision-item={item.no}
        data-collapsed="true"
        data-recommended-fill={filled ? 'true' : undefined}
        data-changed={changed}
        tabIndex={-1}
        ref={cardRef}
        aria-labelledby={questionId}
      >
        <header className="decision-item-head">
          <span className="decision-item-check" aria-hidden="true">{'\u2713'}</span>
          <span className="decision-item-no">{item.no}</span>
          <h3 className="decision-item-question" id={questionId}>{item.title}</h3>
          <span className="decision-item-answer">{answerLine}</span>
          {itemMarks}
          {filledMark}
          <Button size="md" className="decision-item-change" onClick={onExpand}>{t('decision.item.change')}</Button>
        </header>
      </article>
    );
  }

  return (
    <article className="decision-item" data-decision-item={item.no} data-recommended-fill={filled ? 'true' : undefined} data-changed={changed} tabIndex={-1} ref={cardRef} aria-labelledby={questionId}>
      <header className="decision-item-head">
        <span className="decision-item-no">{item.no}</span>
        <h3 className="decision-item-question" id={questionId}>{item.title}</h3>
        <span className="decision-item-kind">{kindLabel(item)}</span>
        {itemMarks}
        {filledMark}
      </header>
      {/* @req FR-DEC-003 AC-3: the question sentence under a heading that is the short title. */}
      {item.question !== null && <p className="decision-item-qtext">{item.question}</p>}
      {itemChanges.map((change) => <DecisionChangeLines key={change.kind} change={change} />)}
      {hint !== null && <p className="decision-item-hint" role="alert">{hint}</p>}
      {item.detail !== null && (
        <details className="decision-item-detail" open>
          <summary>{t('decision.item.detail')}</summary>
          <div className="decision-item-detail-text"><DecisionMarkdown text={item.detail} references={references} /></div>
        </details>
      )}
      {item.type === 'text' ? (
        <div className="decision-item-textbox">
          <textarea
            className="decision-item-text"
            aria-labelledby={questionId}
            value={choice.text}
            placeholder={item.placeholder ?? undefined}
            readOnly={readOnly}
            rows={3}
            {...textInput}
          />
          {item.maxLength !== null && (
            <span className="decision-item-count">{t('decision.item.textCount', { count: codePointLength(choice.text), max: item.maxLength })}</span>
          )}
        </div>
      ) : (
        <div className="decision-options" role={item.type === 'single' ? 'radiogroup' : 'group'} aria-labelledby={questionId}>
          {item.options.map((option) => (
            <OptionRow key={option.key} item={item} option={option} choice={choice} readOnly={readOnly} name={name} onChange={onChange}
              change={changes.find((change) => change.target === 'option' && change.optionKey === option.key)} />
          ))}
          {changes.filter((change) => change.target === 'option' && change.kind === 'removed').map((change) => (
            <RemovedOptionRow key={'removed-' + String(change.optionKey)} change={change} />
          ))}
          {item.allowOther && (
            <div className="decision-option decision-other" data-option-key="other" data-chosen={choice.other ? 'true' : undefined}>
              <label className="decision-option-row">
                <input
                  type={item.type === 'single' ? 'radio' : 'checkbox'}
                  name={name}
                  checked={choice.other}
                  disabled={readOnly || !canPickOther(item, choice)}
                  onChange={() => {
                    const next = pickOther(item, choice);
                    focusOther.current = next.other;
                    onChange(next);
                  }}
                />
                <span className="decision-option-body">
                  <span className="decision-option-label">{t('decision.option.writeOwn')}</span>
                </span>
              </label>
              {choice.other && (
                <input
                  ref={otherInput}
                  type="text"
                  className="decision-option-other-text"
                  aria-label={t('decision.option.writeOwn')}
                  placeholder={t('decision.option.writeOwnPlaceholder')}
                  value={choice.otherText}
                  readOnly={readOnly}
                  onChange={(event) => onChange({ ...choice, otherText: event.target.value })}
                />
              )}
            </div>
          )}
        </div>
      )}
      <hr className="decision-divider" />
      <div className="decision-option decision-later" data-option-key="later" data-chosen={choice.later ? 'true' : undefined}>
        <label className="decision-option-row">
          <input
            type={laterIsRadio ? 'radio' : 'checkbox'}
            name={laterIsRadio ? name : undefined}
            checked={choice.later}
            disabled={readOnly}
            onChange={() => onChange(choice.later ? { ...choice, later: false } : pickLater(choice))}
          />
          <span className="decision-option-body">
            <span className="decision-option-label">{t('decision.option.decideLater')}</span>
          </span>
        </label>
      </div>
      <label className="decision-item-note-field">
        <span className="decision-item-note-label">{t('decision.item.note')}</span>
        <textarea
          className="decision-item-note"
          value={choice.note}
          placeholder={t('decision.item.notePlaceholder')}
          readOnly={readOnly}
          rows={1}
          {...noteInput}
        />
      </label>
      {explain !== undefined && (
        <DecisionExplanationThread itemNo={item.no} references={references} entries={explanations} canAsk={canExplain} actions={explain} />
      )}
    </article>
  );
});
