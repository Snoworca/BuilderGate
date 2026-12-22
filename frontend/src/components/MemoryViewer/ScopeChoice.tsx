import { t, type MessageKey } from '../../i18n/i18n.ts';

const SCOPE_LABEL = {
  all: 'memoryViewer.scope.all',
  global: 'memoryViewer.scope.global',
  workspace: 'memoryViewer.scope.workspace',
} as const satisfies Record<string, MessageKey>;

/** One scope out of the offered ones, as a row of buttons. */
export function ScopeChoice<S extends keyof typeof SCOPE_LABEL>({ scopes, value, onChange, disabled }: { scopes: readonly S[]; value: S; onChange: (scope: S) => void; disabled?: boolean }) {
  return (
    <div className="memory-scope-choice" role="group" aria-label={t('memoryViewer.scope.label')}>
      {scopes.map((scope) => (
        <button key={scope} type="button" aria-pressed={scope === value} disabled={disabled} onClick={() => onChange(scope)}>{t(SCOPE_LABEL[scope])}</button>
      ))}
    </div>
  );
}
