// FR-DEC-007: the target session picker. When the result cannot reach the requester session, or the user asks for
// another, it lists the open sessions by rule. On its own it types into the session chosen with its button; in the
// delivery bar it only reports the pick, and the bar's Submit types into it.
import { useState } from 'react';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { Button } from '../ui';
import { pickedOrPreselected, type DecisionTargetList, type DecisionTargetRule } from './decisionTargetModel.ts';

const RULE_LABEL = {
  'cwd-and-agent': 'decision.target.rule.cwdAndAgent',
  cwd: 'decision.target.rule.cwd',
  workspace: 'decision.target.rule.workspace',
  rest: 'decision.target.rule.rest',
} satisfies Record<DecisionTargetRule, MessageKey>;

interface PickerList {
  /** The ranked sessions, read again with the request; the preselection stands only until the user picks. */
  list: DecisionTargetList;
  busy: boolean;
}

/** The picker with its own Choose button, as for an explanation question (FR-DEC-012 AC-12). */
interface ChoosingPicker extends PickerList {
  onChoose: (sessionKey: string) => void;
  /** Absent while the picker must stay, because the target is gone. */
  onClose?: () => void;
  selected?: never;
  onSelect?: never;
}

/** The picker of the delivery bar: no buttons, the bar holds the pick (FR-DEC-007 AC-19). */
interface SelectingPicker extends PickerList {
  selected: string | null;
  onSelect: (sessionKey: string) => void;
  onChoose?: never;
  onClose?: never;
}

export type DecisionTargetPickerProps = ChoosingPicker | SelectingPicker;

// @req FR-DEC-007 AC-4 AC-5 AC-7 AC-19
export function DecisionTargetPicker(props: DecisionTargetPickerProps) {
  const { list, busy, onChoose, onClose, onSelect } = props;
  /** The session the user picked; undefined until a pick, after which no preselection replaces it. */
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const selected = onSelect !== undefined ? props.selected ?? null : pickedOrPreselected(list, picked);
  const pick = onSelect ?? setPicked;
  return (
    <section className="decision-target-picker" aria-label={t('decision.target.title')}>
      <h3 className="decision-section-title">{t('decision.target.title')}</h3>
      {list.targets.length === 0
        ? <p className="decision-target-empty">{t('decision.target.empty')}</p>
        : (
          <div className="decision-target-list" role="radiogroup" aria-label={t('decision.target.title')}>
            {list.targets.map((target) => (
              <label key={target.sessionKey} className="decision-target-row" data-target-session={target.sessionKey} data-target-rule={target.rule}>
                <input
                  type="radio"
                  name="decision-target"
                  checked={selected === target.sessionKey}
                  disabled={busy}
                  onChange={() => pick(target.sessionKey)}
                />
                <span className="decision-target-alias">{target.alias}</span>
                {target.cwd !== null && <span className="decision-target-cwd">{target.cwd}</span>}
                <span className="decision-target-rule">{t(RULE_LABEL[target.rule])}</span>
              </label>
            ))}
          </div>
        )}
      {onChoose !== undefined && (
        <div className="decision-target-actions">
          <Button
            variant="primary"
            size="sm"
            className="decision-target-choose"
            disabled={busy || selected === null}
            onClick={() => { if (selected !== null) onChoose(selected); }}
          >
            {t('decision.target.choose')}
          </Button>
          {onClose !== undefined && (
            <Button size="sm" className="decision-target-close" onClick={onClose}>{t('common.close')}</Button>
          )}
        </div>
      )}
    </section>
  );
}
