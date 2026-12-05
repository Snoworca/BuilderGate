// FR-DEC-007: the target session picker. When the result cannot reach the requester session, or the user asks for
// another, it lists the open sessions by rule and types the result into the one chosen, or records it only.
import { useState } from 'react';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { Button } from '../ui';
import type { DecisionTargetList, DecisionTargetRule } from './decisionTargetModel.ts';

const RULE_LABEL = {
  'cwd-and-agent': 'decision.target.rule.cwdAndAgent',
  cwd: 'decision.target.rule.cwd',
  workspace: 'decision.target.rule.workspace',
  rest: 'decision.target.rule.rest',
} satisfies Record<DecisionTargetRule, MessageKey>;

export interface DecisionTargetPickerProps {
  /** The ranked sessions, read again with the request; the preselection stands only until the user picks. */
  list: DecisionTargetList;
  busy: boolean;
  onChoose: (sessionKey: string) => void;
  /** Absent where Record only means nothing, as for an explanation question (FR-DEC-012 AC-12). */
  onRecordOnly?: () => void;
  /** Absent while the picker must stay, because the target is gone. */
  onClose?: () => void;
}

/** The user's pick while it is still listed, else none; before any pick, the preselection. */
function pickedOrPreselected(list: DecisionTargetList, picked: string | undefined): string | null {
  if (picked === undefined) return list.preselected;
  return list.targets.some((target) => target.sessionKey === picked) ? picked : null;
}

// @req FR-DEC-007 AC-4 AC-5 AC-7
export function DecisionTargetPicker({ list, busy, onChoose, onRecordOnly, onClose }: DecisionTargetPickerProps) {
  /** The session the user picked; undefined until a pick, after which no preselection replaces it. */
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const selected = pickedOrPreselected(list, picked);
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
                  onChange={() => setPicked(target.sessionKey)}
                />
                <span className="decision-target-alias">{target.alias}</span>
                {target.cwd !== null && <span className="decision-target-cwd">{target.cwd}</span>}
                <span className="decision-target-rule">{t(RULE_LABEL[target.rule])}</span>
              </label>
            ))}
          </div>
        )}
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
        {onRecordOnly !== undefined && (
          <Button size="sm" className="decision-target-record-only" disabled={busy} onClick={onRecordOnly}>
            {t('decision.delivery.action.recordOnly')}
          </Button>
        )}
        {onClose !== undefined && (
          <Button size="sm" className="decision-target-close" onClick={onClose}>{t('common.close')}</Button>
        )}
      </div>
    </section>
  );
}
