import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import pool from '../../db/pool';
import config from '../../config';
import { AuthSessionContext, hashToken, SessionService } from './session.service';
import { MfaError, MfaService } from './mfa.service';
import { requireSameOrigin } from './origin.middleware';
import { LoginRateLimiter, loginRateLimiter } from './login-rate-limit';
import { SESSION_COOKIE } from './session-cookie';

/** Wrong-current-password guessing from a stolen session: per client+account, per account, per client. Success refunds. */
export const passwordChangeRateLimiter = new LoginRateLimiter({ maxPerIp: 30, maxPerEmailIp: 5, maxPerEmail: 10 });

/**
 * Guessing a six-digit code or the password behind an MFA change: per account and client. Success refunds. Recovery codes (64 random bits) are
 * counted apart, so that someone who only knows the password cannot use up the attempts of the owner who still has one.
 */
export const mfaRateLimiter = new LoginRateLimiter({ maxPerIp: 30, maxPerEmailIp: 5, maxPerEmail: 10 });

const COOKIE_MAX_AGE_MS = 12 * 60 * 60 * 1000;

export const authRouter = Router();

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    void handler(req, res, next).catch(next);
  };
}

function serviceOr503(res: Response): SessionService | null {
  if (!pool) {
    res.status(503).json({ error: 'Database unavailable', code: 'DB_UNAVAILABLE' });
    return null;
  }
  return new SessionService(pool);
}

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;

  for (const part of header.split(';')) {
    const [rawName, ...rawValue] = part.trim().split('=');
    if (rawName === name) {
      try {
        return decodeURIComponent(rawValue.join('='));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Session cookie flags. Secure is mandatory in production; HttpOnly and SameSite=Lax always. */
export function sessionCookieOptions(env: string = config.env) {
  return { httpOnly: true, sameSite: 'lax' as const, secure: env === 'production', path: '/' };
}

function setSessionCookie(res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, {
    ...sessionCookieOptions(),
    maxAge: COOKIE_MAX_AGE_MS,
  });
}

function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, sessionCookieOptions());
}

authRouter.post('/auth/login', requireSameOrigin, asyncRoute(async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!email || email.length > 254 || !password || password.length > 256) {
    res.status(400).json({ error: 'Invalid login request', code: 'INVALID_LOGIN_REQUEST' });
    return;
  }

  const service = serviceOr503(res);
  if (!service) return;

  const attempt = loginRateLimiter.reserve(req.ip ?? 'unknown', email);
  if (!attempt.allowed) {
    res.setHeader('Retry-After', String(attempt.retryAfterSeconds));
    res.status(429).json({ error: 'Too many login attempts', code: 'LOGIN_RATE_LIMITED' });
    return;
  }

  let result;
  try {
    result = await service.login(email, password, req.ip);
  } catch (error) {
    attempt.release(true); // infrastructure failure is not a failed guess
    throw error;
  }
  if (!result) {
    res.status(401).json({ error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' });
    return;
  }

  attempt.release(true);
  const { token, ...context } = result;
  setSessionCookie(res, token);
  res.status(200).json(await service.view(context));
}));

authRouter.get('/auth/session', asyncRoute(async (req, res) => {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) {
    res.status(401).json({ error: 'Unauthenticated' });
    return;
  }

  const service = serviceOr503(res);
  if (!service) return;

  const context = await service.getContext(token);
  if (!context) {
    clearSessionCookie(res);
    res.status(401).json({ error: 'Unauthenticated' });
    return;
  }

  res.status(200).json(await service.view(context));
}));

authRouter.post('/auth/switch-company', requireSameOrigin, asyncRoute(async (req, res) => {
  const token = readCookie(req, SESSION_COOKIE);
  const companyId = typeof req.body?.companyId === 'string' ? req.body.companyId : '';

  if (!token) {
    res.status(401).json({ error: 'Unauthenticated' });
    return;
  }
  if (!companyId) {
    res.status(400).json({ error: 'companyId is required' });
    return;
  }

  const service = serviceOr503(res);
  if (!service) return;

  const context = await service.switchCompany(token, companyId);
  if (context === null) {
    clearSessionCookie(res);
    res.status(401).json({ error: 'Unauthenticated' });
    return;
  }
  if (context === 'forbidden') {
    res.status(403).json({ error: 'Company access denied' });
    return;
  }

  res.status(200).json(await service.view(context));
}));

authRouter.post('/auth/change-password', requireSameOrigin, asyncRoute(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) {
    res.status(401).json({ error: 'Unauthenticated' });
    return;
  }
  const body = req.body as Record<string, unknown> | undefined;
  const keysOk = !!body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every((k) => k === 'currentPassword' || k === 'newPassword');
  const currentPassword = keysOk && typeof body!.currentPassword === 'string' ? body!.currentPassword : '';
  const newPassword = keysOk && typeof body!.newPassword === 'string' ? body!.newPassword : '';
  if (!currentPassword || currentPassword.length > 256 || !newPassword || newPassword.length > 256) {
    res.status(400).json({ error: 'Invalid password request', code: 'INVALID_PASSWORD_REQUEST' });
    return;
  }

  const service = serviceOr503(res);
  if (!service) return;

  // Throttle by account (session user), never by anything the client controls except the IP.
  const probe = await service.getContext(token);
  if (!probe) {
    clearSessionCookie(res);
    res.status(401).json({ error: 'Unauthenticated' });
    return;
  }
  const attempt = passwordChangeRateLimiter.reserve(req.ip ?? 'unknown', probe.user.id);
  if (!attempt.allowed) {
    res.setHeader('Retry-After', String(attempt.retryAfterSeconds));
    res.status(429).json({ error: 'Too many attempts', code: 'PASSWORD_RATE_LIMITED' });
    return;
  }

  let result;
  try {
    result = await service.changePassword(token, currentPassword, newPassword);
  } catch (error) {
    attempt.release(true);
    throw error;
  }
  if (result === null) {
    attempt.release(true);
    clearSessionCookie(res);
    res.status(401).json({ error: 'Unauthenticated' });
    return;
  }
  if (typeof result === 'string') {
    if (result === 'invalid_current') {
      res.status(400).json({ error: 'Current password is incorrect', code: 'INVALID_CURRENT_PASSWORD' });
    } else {
      attempt.release(true); // a policy rejection after a correct current password is not a guess
      res.status(400).json({ error: 'Password does not meet requirements', code: result });
    }
    return;
  }

  attempt.release(true);
  setSessionCookie(res, result.token);
  res.status(200).json(await service.view(result.context));
}));

/** Common shell of the second-factor routes: exact body, live session, throttling per account, stable error codes. */
function mfaRoute(keys: string[], pending: boolean, handler: (input: Record<string, string>, session: AuthSessionContext, token: string, req: Request, res: Response) => Promise<void>): RequestHandler {
  return asyncRoute(async (req, res) => {
    const token = readCookie(req, SESSION_COOKIE);
    const service = serviceOr503(res);
    if (!service) return;
    const session = token ? await service.getContext(token) : null;
    if (!token || !session) { clearSessionCookie(res); res.status(401).json({ error: 'Unauthenticated' }); return; }
    if ((session.user.mfaPending === true) !== pending) { res.status(409).json({ error: 'Second factor state does not allow this step', code: pending ? 'MFA_NOT_PENDING' : 'MFA_REQUIRED' }); return; }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const valid = typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every((k) => keys.includes(k))
      && keys.every((k) => typeof body[k] === 'string' && (body[k] as string).trim().length > 0 && (body[k] as string).length <= 256);
    if (!valid) { res.status(400).json({ error: 'Invalid second factor request', code: 'INVALID_MFA_REQUEST' }); return; }
    const attempt = mfaRateLimiter.reserve(req.ip ?? 'unknown', pending && !/^\d{6}$/.test(String(body['code']).trim()) ? `recovery:${session.user.id}` : session.user.id);
    if (!attempt.allowed) {
      res.setHeader('Retry-After', String(attempt.retryAfterSeconds));
      res.status(429).json({ error: 'Too many attempts', code: 'MFA_RATE_LIMITED' });
      return;
    }
    try {
      await handler(body as Record<string, string>, session, token, req, res);
      if (res.statusCode < 400) attempt.release(true);
    } catch (error) {
      if (!(error instanceof MfaError)) { attempt.release(true); throw error; }
      const guess = error.code === 'MFA_INVALID_CODE' || error.code === 'INVALID_CURRENT_PASSWORD';
      if (!guess) attempt.release(true);
      res.status(guess ? 400 : 409).json({ error: 'Second factor request refused', code: error.code });
    }
  });
}

authRouter.get('/auth/mfa', asyncRoute(async (req, res) => {
  const token = readCookie(req, SESSION_COOKIE);
  const service = serviceOr503(res);
  if (!service) return;
  const session = token ? await service.getContext(token) : null;
  if (!session || session.user.mfaPending) { res.status(401).json({ error: 'Unauthenticated' }); return; }
  res.json(await new MfaService(pool!).status(session.user.id));
}));

authRouter.post('/auth/mfa/verify', requireSameOrigin, mfaRoute(['code'], true, async (input, session, token, req, res) => {
  if (!(await new MfaService(pool!).verifySession(session.user.id, hashToken(token), input['code']!.trim(), req.ip))) {
    res.status(400).json({ error: 'Invalid code', code: 'MFA_INVALID_CODE' });
    return;
  }
  const service = new SessionService(pool!);
  const context = await service.getContext(token);
  if (!context) { res.status(401).json({ error: 'Unauthenticated' }); return; }
  res.json(await service.view(context));
}));

authRouter.post('/auth/mfa/enroll', requireSameOrigin, mfaRoute(['password'], false, async (input, session, _token, _req, res) => {
  res.json(await new MfaService(pool!).start(session.user.id, session.user.email, input['password']!));
}));

authRouter.post('/auth/mfa/confirm', requireSameOrigin, mfaRoute(['code'], false, async (input, session, token, _req, res) => {
  res.json(await new MfaService(pool!).confirm(session.user.id, input['code']!.trim(), hashToken(token)));
}));

authRouter.post('/auth/mfa/disable', requireSameOrigin, mfaRoute(['password', 'code'], false, async (input, session, _token, _req, res) => {
  await new MfaService(pool!).disable(session.user.id, input['password']!, input['code']!.trim());
  res.status(204).end();
}));

authRouter.post('/auth/logout', requireSameOrigin, asyncRoute(async (req, res) => {
  const token = readCookie(req, SESSION_COOKIE);
  clearSessionCookie(res);

  const service = serviceOr503(res);
  if (!service) return;

  if (token) await service.logout(token, req.ip);
  res.status(204).end();
}));

export { readCookie, SESSION_COOKIE };
