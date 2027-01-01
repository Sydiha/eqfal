import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { companyChangedUnderPage, setScreenCompany, whileSwitching } from '../api/companyRequests';
import { parseApiError, toApiError } from '../api/apiError';

export interface AuthCompany {
  id: string;
  name: string;
  name_ar: string | null;
}

export interface AuthUser {
  id: string;
  email: string;
  /** Administrator-entered name; null/absent when not set (the header then shows the email). */
  displayName?: string | null;
  /** Global System Admin (server-verified on every admin request; this flag only shows the administration UI). */
  isSystemAdmin?: boolean;
  /** Set after an administrative reset: only the change-password screen and sign-out are available until it is cleared. */
  mustChangePassword?: boolean;
  /** The password was accepted; the second-factor code is still required. */
  mfaPending?: boolean;
  /** Policy requires a second factor and the account has none yet. */
  mfaEnrollmentRequired?: boolean;
}

export interface AuthSession {
  user: AuthUser;
  allowedCompanies: AuthCompany[];
  activeCompanyId: string | null;
  /** Role of the active company's membership, for display only (null for System Admin without membership or no role). */
  activeRole?: { name: string; isFullAccess: boolean } | null;
  capabilities: string[];
}

interface AuthContextValue {
  loading: boolean;
  session: AuthSession | null;
  login: (email: string, password: string) => Promise<boolean>;
  logout: (reason?: 'idle') => Promise<void>;
  /** True after an automatic sign-out for inactivity, until the next sign-in. */
  signedOutIdle?: boolean;
  /** Resolves on success (session replaced); rejects with an ApiError carrying a stable `code` otherwise. */
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  switchCompany: (companyId: string) => Promise<boolean>;
  refreshSession: () => Promise<void>;
  handleUnauthorized: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

async function parseSession(response: Response): Promise<AuthSession | null> {
  if (!response.ok) return null;
  return response.json() as Promise<AuthSession>;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [session, setSessionState] = useState<AuthSession | null>(null);
  const [signedOutIdle, setSignedOutIdle] = useState(false);
  // The request header follows the session at once, before any screen of the new company sends a request.
  const setSession = useCallback((next: AuthSession | null) => { setScreenCompany(next?.activeCompanyId ?? null); setSessionState(next); }, []);
  const handleUnauthorized = useCallback(() => setSession(null), [setSession]);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const response = await fetch('/api/auth/session', { credentials: 'same-origin' });
        const next = await parseSession(response);
        if (!cancelled) setSession(next);
      } catch {
        if (!cancelled) setSession(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [setSession]);

  const login = useCallback(async (email: string, password: string): Promise<boolean> => {
    let response: Response;
    try {
      response = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
    } catch (reason) {
      throw toApiError(reason);
    }
    // 401 means the credentials were rejected; any other failure (400/403/503/5xx) is surfaced
    // as an ApiError so the form never tells the user their password is wrong for a service issue.
    if (!response.ok && response.status !== 401) throw await parseApiError(response);
    const next = await parseSession(response);
    setSession(next);
    return next !== null;
  }, [setSession]);

  const logout = useCallback(async (reason?: 'idle'): Promise<void> => {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
      });
    } finally {
      setSignedOutIdle(reason === 'idle');
      setSession(null);
    }
  }, [setSession]);

  const changePassword = useCallback(async (currentPassword: string, newPassword: string): Promise<void> => {
    let response: Response;
    try {
      response = await fetch('/api/auth/change-password', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
    } catch (reason) {
      throw toApiError(reason);
    }
    if (response.status === 401) { setSession(null); }
    if (!response.ok) throw await parseApiError(response);
    // The server ended every old session and issued a fresh cookie for this browser: adopt the returned context.
    setSession(await response.json() as AuthSession);
  }, [setSession]);

  const switchCompany = useCallback((companyId: string): Promise<boolean> => whileSwitching(async () => {
    const response = await fetch('/api/auth/switch-company', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ companyId }),
    });

    if (response.status === 401) {
      setSession(null);
      return false;
    }

    const next = await parseSession(response);
    if (!next) return false;
    setSession(next);
    return true;
  }), [setSession]);


  const refreshSession = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch('/api/auth/session', { credentials: 'same-origin' });
      if (response.status === 401) { setSession(null); return; }
      const next = await parseSession(response);
      if (next && !companyChangedUnderPage(next.activeCompanyId)) setSession(next);
    } catch {
      // keep the current session; the next request surfaces any real failure
    }
  }, [setSession]);

  return (
    <AuthContext.Provider value={{ loading, session, signedOutIdle, login, logout, changePassword, switchCompany, refreshSession, handleUnauthorized }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an <AuthProvider>');
  return ctx;
}
