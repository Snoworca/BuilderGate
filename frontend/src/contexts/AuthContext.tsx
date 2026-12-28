/**
 * Auth Context
 * Phase 7: Frontend Security
 *
 * Global authentication state management
 */

import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import type { ReactNode } from 'react';
import { tokenStorage } from '../services/tokenStorage';
import { trackRefresh, waitForRefreshInFlight } from '../services/refreshInFlight.ts';
import { authApi, passkeyApi } from '../services/api';
import { tryLocalLogin } from '../services/localLogin';
import { startAuthentication } from '@simplewebauthn/browser';
import { runPasskeyLogin } from '../services/passkeyLogin';
import type { AuthState, BootstrapStatusResponse } from '../types';
import { t } from '../i18n/i18n.ts';

// ============================================================================
// Context Type
// ============================================================================

interface AuthContextType extends AuthState {
  login: (password: string) => Promise<boolean>;
  /** FR-PASSKEY-001 AC-2 */
  loginWithPasskey: () => Promise<boolean>;
  bootstrapPassword: (password: string, confirmPassword: string) => Promise<boolean>;
  verify2FA: (otpCode: string) => Promise<boolean>;
  logout: () => Promise<void>;
  refreshToken: () => Promise<boolean>;
}

const AuthContext = createContext<AuthContextType | null>(null);

const CONFIGURED_BOOTSTRAP_STATE: BootstrapStatusResponse = {
  setupRequired: false,
  requesterAllowed: false,
  allowPolicy: 'configured',
};

// ============================================================================
// Auth Provider
// ============================================================================

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    isAuthenticated: false,
    isLoading: true,
      error: null,
      requires2FA: false,
      tempToken: null,
      nextStage: null,
      expiresAt: null,
      bootstrapStatus: null,
      bootstrapError: null,
    });
  // SEC-BGSTAB-008 AC-9: false from the start of a logout here to the next login.
  const loggedInRef = useRef(false);
  useEffect(() => { loggedInRef.current = state.isAuthenticated; }, [state.isAuthenticated]);

  const fetchBootstrapStatus = useCallback(async (): Promise<{
    bootstrapStatus: BootstrapStatusResponse | null;
    bootstrapError: string | null;
  }> => {
    try {
      const bootstrapStatus = await authApi.getBootstrapStatus();
      return { bootstrapStatus, bootstrapError: null };
    } catch (error) {
      return {
        bootstrapStatus: null,
        bootstrapError: error instanceof Error ? error.message : t('auth.error.bootstrapStatus'),
      };
    }
  }, []);

  // FR-BGSTAB-034: with auth.localhostNoAuth on, a browser on this computer gets a token
  // without the login screen. A refusal leaves everything as it was.
  const localLoginState = useCallback(async (): Promise<AuthState | null> => {
    if (!await tryLocalLogin(() => authApi.localLogin(), tokenStorage)) return null;
    return {
      isAuthenticated: true,
      isLoading: false,
      error: null,
      requires2FA: false,
      tempToken: null,
      nextStage: null,
      expiresAt: tokenStorage.getExpiresAt(),
      bootstrapStatus: CONFIGURED_BOOTSTRAP_STATE,
      bootstrapError: null,
    };
  }, []);

  // Check token on mount
  useEffect(() => {
    let active = true;

    const initialize = async () => {
      const token = tokenStorage.getToken();
      if (token && !tokenStorage.isExpired()) {
        const { bootstrapStatus, bootstrapError } = await fetchBootstrapStatus();
        if (!active) return;

        if (bootstrapStatus?.setupRequired) {
          tokenStorage.clearToken();
          setState({
            isAuthenticated: false,
            isLoading: false,
            error: null,
            requires2FA: false,
            tempToken: null,
            nextStage: null,
            expiresAt: null,
            bootstrapStatus,
            bootstrapError,
          });
          return;
        }

        if (!active) return;
        setState({
          isAuthenticated: true,
          isLoading: false,
          error: null,
          requires2FA: false,
          tempToken: null,
          nextStage: null,
          expiresAt: tokenStorage.getExpiresAt(),
          bootstrapStatus: bootstrapStatus ?? CONFIGURED_BOOTSTRAP_STATE,
          bootstrapError,
        });
        return;
      }

      tokenStorage.clearToken();
      const local = await localLoginState();
      if (!active) return;
      if (local) {
        setState(local);
        return;
      }
      const { bootstrapStatus, bootstrapError } = await fetchBootstrapStatus();
      if (!active) return;
      setState({
        isAuthenticated: false,
        isLoading: false,
        error: null,
        requires2FA: false,
        tempToken: null,
        nextStage: null,
        expiresAt: null,
        bootstrapStatus,
        bootstrapError,
      });
    };

    void initialize();

    return () => {
      active = false;
    };
  }, [fetchBootstrapStatus, localLoginState]);

  // Listen for auth-expired events from API layer (e.g. 401 responses)
  useEffect(() => {
    const handleAuthExpired = () => {
      // @req SEC-BGSTAB-008 AC-9: a request refused because the user logged out is no expired login.
      if (!loggedInRef.current) return;
      void (async () => {
        tokenStorage.clearToken();
        const local = await localLoginState();
        if (local) {
          setState(local);
          return;
        }
        const { bootstrapStatus, bootstrapError } = await fetchBootstrapStatus();
        setState({
          isAuthenticated: false,
          isLoading: false,
          error: t('auth.error.sessionExpired'),
          requires2FA: false,
          tempToken: null,
          nextStage: null,
          expiresAt: null,
          bootstrapStatus,
          bootstrapError,
        });
      })();
    };
    window.addEventListener('auth-expired', handleAuthExpired);
    return () => window.removeEventListener('auth-expired', handleAuthExpired);
  }, [fetchBootstrapStatus, localLoginState]);

  // Login handler
  const login = useCallback(async (password: string): Promise<boolean> => {
    setState(s => ({ ...s, isLoading: true, error: null }));

    try {
      const response = await authApi.login(password);

      if (response.requires2FA) {
        setState(s => ({
          ...s,
          isLoading: false,
          requires2FA: true,
          tempToken: response.tempToken || null,
          nextStage: response.nextStage || null,
          bootstrapStatus: CONFIGURED_BOOTSTRAP_STATE,
          bootstrapError: null,
        }));
        return false;
      }

      if (response.token && response.expiresIn) {
        tokenStorage.setToken(response.token, response.expiresIn);
        setState(s => ({
          ...s,
          isAuthenticated: true,
          isLoading: false,
          expiresAt: Date.now() + response.expiresIn!,
          bootstrapStatus: CONFIGURED_BOOTSTRAP_STATE,
          bootstrapError: null,
        }));
        return true;
      }

      throw new Error(t('auth.error.invalidResponse'));
    } catch (err) {
      const message = err instanceof Error ? err.message : t('auth.error.loginFailed');
      setState(s => ({ ...s, isLoading: false, error: message }));
      return false;
    }
  }, []);

  const loginWithPasskey = useCallback(async (): Promise<boolean> => {
    setState(s => ({ ...s, isLoading: true, error: null }));
    const result = await runPasskeyLogin({
      getOptions: () => passkeyApi.getLoginOptions(),
      authenticate: (optionsJSON) => startAuthentication({ optionsJSON }),
      verify: (challengeId, response) => passkeyApi.verifyLogin(challengeId, response),
      storage: tokenStorage,
    });
    if (result.status === 'ok') {
      setState(s => ({
        ...s,
        isAuthenticated: true,
        isLoading: false,
        error: null,
        requires2FA: false,
        tempToken: null,
        nextStage: null,
        expiresAt: Date.now() + result.expiresIn,
        bootstrapStatus: CONFIGURED_BOOTSTRAP_STATE,
        bootstrapError: null,
      }));
      return true;
    }
    setState(s => ({
      ...s,
      isLoading: false,
      error: result.status === 'error' ? (result.message || t('auth.passkey.failed')) : null,
    }));
    return false;
  }, []);

  const bootstrapPassword = useCallback(async (password: string, confirmPassword: string): Promise<boolean> => {
    setState(s => ({ ...s, isLoading: true, error: null }));

    try {
      const response = await authApi.bootstrapPassword(password, confirmPassword);
      tokenStorage.setToken(response.token, response.expiresIn);
      setState(s => ({
        ...s,
        isAuthenticated: true,
        isLoading: false,
        error: null,
        requires2FA: false,
        tempToken: null,
        nextStage: null,
        expiresAt: Date.now() + response.expiresIn,
        bootstrapStatus: CONFIGURED_BOOTSTRAP_STATE,
        bootstrapError: null,
      }));
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : t('auth.error.bootstrapFailed');
      setState(s => ({ ...s, isLoading: false, error: message }));
      return false;
    }
  }, []);

  // 2FA verification handler
  const verify2FA = useCallback(async (otpCode: string): Promise<boolean> => {
    if (!state.tempToken) {
      setState(s => ({ ...s, error: t('auth.error.noPendingTwoFactor') }));
      return false;
    }

    setState(s => ({ ...s, isLoading: true, error: null }));

    try {
      const response = await authApi.verify(state.tempToken, otpCode, state.nextStage ?? undefined);

      if (response.nextStage && !response.token) {
        setState(s => ({
          ...s,
          isLoading: false,
          nextStage: response.nextStage!,
          tempToken: response.tempToken ?? s.tempToken,
        }));
        return false;
      }

      if (response.token && response.expiresIn) {
        tokenStorage.setToken(response.token, response.expiresIn);
        setState(s => ({
          ...s,
          isAuthenticated: true,
          isLoading: false,
          requires2FA: false,
          tempToken: null,
          nextStage: null,
          expiresAt: Date.now() + response.expiresIn!,
          bootstrapStatus: CONFIGURED_BOOTSTRAP_STATE,
          bootstrapError: null,
        }));
        return true;
      }

      throw new Error(response.message || t('auth.error.verifyFailed'));
    } catch (err) {
      const message = err instanceof Error ? err.message : t('auth.error.verifyFailed');
      setState(s => ({ ...s, isLoading: false, error: message }));
      return false;
    }
  }, [state.tempToken, state.nextStage]);

  // Logout handler
  const logout = useCallback(async (): Promise<void> => {
    loggedInRef.current = false;
    try {
      await authApi.logout();
    } catch {
      // Ignore errors, logout anyway
    }
    tokenStorage.clearToken();
    const { bootstrapStatus, bootstrapError } = await fetchBootstrapStatus();
    setState({
      isAuthenticated: false,
      isLoading: false,
      error: null,
      requires2FA: false,
      tempToken: null,
      nextStage: null,
      expiresAt: null,
      bootstrapStatus,
      bootstrapError,
    });
  }, [fetchBootstrapStatus]);

  // Token refresh handler
  const refreshToken = useCallback(async (): Promise<boolean> => {
    try {
      // SEC-BGSTAB-008 AC-1: a password change in flight brings a token this refresh must not overwrite.
      await waitForRefreshInFlight();
      // REL-BGSTAB-045 AC-3: requests that get 401 meanwhile wait for this to store the new token.
      const response = await trackRefresh((async () => {
        const next = await authApi.refresh();
        tokenStorage.setToken(next.token, next.expiresIn);
        return next;
      })());
      setState(s => ({
        ...s,
        expiresAt: Date.now() + response.expiresIn
      }));
      return true;
    } catch {
      return false;
    }
  }, []);

  return (
    <AuthContext.Provider value={{ ...state, login, loginWithPasskey, bootstrapPassword, verify2FA, logout, refreshToken }}>
      {children}
    </AuthContext.Provider>
  );
}

// ============================================================================
// Hook
// ============================================================================

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextType {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
}
