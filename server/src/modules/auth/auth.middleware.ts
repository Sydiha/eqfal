import { Request, Response, NextFunction } from 'express';
import pool from '../../db/pool';
import { readCookie, SESSION_COOKIE } from './auth.router';
import { AuthSessionContext, SessionService } from './session.service';

export const COMPANY_HEADER = 'x-eqfal-company';

const AUTH_CONTEXT = Symbol('eqfal.authContext');

type RequestWithAuth = Request & { [AUTH_CONTEXT]?: AuthSessionContext };

export function getAuthenticatedContext(req: Request): AuthSessionContext | null {
  return (req as RequestWithAuth)[AUTH_CONTEXT] ?? null;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!pool) {
    res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
    return;
  }

  const token = readCookie(req, SESSION_COOKIE);
  if (!token) {
    res.status(401).json({ error: 'Unauthenticated' });
    return;
  }

  let context: AuthSessionContext | null;
  try {
    context = await new SessionService(pool).getContext(token);
  } catch (error) {
    // Express 4 does not catch async rejections: forward to the central error boundary (generic 500, details only in logs).
    next(error);
    return;
  }
  if (!context) {
    res.status(401).json({ error: 'Unauthenticated' });
    return;
  }

  if (context.user.mfaPending) {
    res.status(403).json({ error: 'Second factor required', code: 'MFA_REQUIRED' });
    return;
  }

  // A user holding an administratively issued temporary password may only change it (auth router) or sign out.
  if (context.user.mustChangePassword) {
    res.status(403).json({ error: 'Password change required', code: 'PASSWORD_CHANGE_REQUIRED' });
    return;
  }

  if (context.user.mfaEnrollmentRequired) {
    res.status(403).json({ error: 'Second factor enrollment required', code: 'MFA_ENROLLMENT_REQUIRED' });
    return;
  }

  // The active company lives in the session, so a second tab can change it under this one. The app sends the company its
  // screen is showing; a request built for another company is refused before any handler runs, reads included.
  const screenCompany = req.get(COMPANY_HEADER);
  if (screenCompany !== undefined && screenCompany !== context.activeCompanyId) {
    res.status(409).json({ error: 'The active company changed in another tab', code: 'COMPANY_CONTEXT_CHANGED' });
    return;
  }

  (req as RequestWithAuth)[AUTH_CONTEXT] = context;
  next();
}

export function requireActiveCompany(req: Request, res: Response, next: NextFunction): void {
  const context = getAuthenticatedContext(req);
  if (!context) {
    res.status(401).json({ error: 'Unauthenticated' });
    return;
  }
  if (!context.activeCompanyId) {
    res.status(403).json({ error: 'No active company', code: 'NO_ACTIVE_COMPANY' });
    return;
  }
  next();
}

export function requireCapability(capability: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const context = getAuthenticatedContext(req);
    if (!context) {
      res.status(401).json({ error: 'Unauthenticated' });
      return;
    }
    if (!context.activeCompanyId || !context.capabilities.includes(capability)) {
      res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
      return;
    }
    next();
  };
}
