/**
 * Login Form Component
 * Phase 7: Frontend Security
 */

import { useEffect, useState } from 'react';
import { browserSupportsWebAuthn } from '@simplewebauthn/browser';
import type { FormEvent, KeyboardEvent } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { t } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon';
import { Button, Field, Spinner, TextInput } from '../ui';
import { passkeyApi } from '../../services/api';
import { passkeyLoginMethods, type PasskeyLoginMethods } from '../../services/passkeyLogin';
import './Auth.css';

export function LoginForm() {
  const [password, setPassword] = useState('');
  const { login, loginWithPasskey, isLoading, error, bootstrapError } = useAuth();
  // FR-PASSKEY-001 AC-2 AC-6: offer a passkey only when one exists for this host.
  // @req FR-PASSKEY-002 AC-1 AC-4: passkey-only hides the password form; off keeps it as it was.
  const [methods, setMethods] = useState<PasskeyLoginMethods>(() => passkeyLoginMethods(null, false));
  const passkeyOffered = methods.passkey;

  useEffect(() => {
    let active = true;
    passkeyApi.getStatus()
      .then((status) => { if (active) setMethods(passkeyLoginMethods(status, browserSupportsWebAuthn())); })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password.trim()) return;
    await login(password);
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !isLoading && password.trim()) {
      handleSubmit(e);
    }
  };

  return (
    <div className="auth-container">
      <div className="auth-card">
        <div className="auth-logo">
          <img src="/logo.svg" alt="BuilderGate" className="auth-logo-icon" width="64" height="64" />
          <h1>BuilderGate</h1>
        </div>

        <form onSubmit={handleSubmit} className="auth-form">
          {methods.password && (
            <>
              <Field label={t('auth.field.password')} htmlFor="password">
                <TextInput
                  id="password"
                  type="password"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder={t('auth.login.passwordPlaceholder')}
                  disabled={isLoading}
                  autoFocus
                  autoComplete="current-password"
                />
              </Field>

              <Button
                type="submit"
                variant="primary"
                className="auth-button"
                disabled={isLoading || !password.trim()}
              >
                {isLoading ? (
                  <>
                    <Spinner />
                    {t('auth.login.submitting')}
                  </>
                ) : (
                  t('auth.login.submit')
                )}
              </Button>
            </>
          )}

          {!methods.password && methods.passkey && (
            <p className="auth-notice" data-testid="passkey-only-notice">{t('auth.passkey.onlyNotice')}</p>
          )}

          {methods.passkeyUnreachable && (
            <div className="auth-warning" role="alert" data-testid="passkey-only-unreachable">
              <Icon name="alert" />
              <span>{t('auth.passkey.unreachable')}</span>
            </div>
          )}

          {passkeyOffered && (
            <Button
              type="button"
              variant={methods.password ? 'secondary' : 'primary'}
              icon="lock"
              className="auth-button"
              data-testid="passkey-login-button"
              disabled={isLoading}
              onClick={() => { void loginWithPasskey(); }}
            >
              {t('auth.passkey.login')}
            </Button>
          )}

          {(error || bootstrapError) && (
            <div className="auth-error" role="alert">
              <Icon name="alert" />
              <span>{error || bootstrapError}</span>
            </div>
          )}
        </form>
      </div>
    </div>
  );
}
