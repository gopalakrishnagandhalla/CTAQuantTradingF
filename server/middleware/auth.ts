import fs from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { recordSecurityAuditEvent } from '../monitoring/securityAudit.ts';

export type AuthRole = 'ADMIN' | 'OPERATOR' | 'VIEWER';

export interface VerifiedAuthUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  role: AuthRole;
}

export interface DecodedTokenClaims {
  uid: string;
  email?: string;
  email_verified?: boolean;
  role?: unknown;
  admin?: unknown;
}

export type AuthTokenVerifierFn = (idToken: string) => Promise<DecodedTokenClaims>;

declare global {
  namespace Express {
    interface Request {
      authUser?: VerifiedAuthUser | null;
    }
  }
}

let customVerifierForTests: AuthTokenVerifierFn | null = null;
let bootstrapAdminEmail: string | null = null;

function loadProjectIdFromAppletConfig(): string | null {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (!fs.existsSync(cfgPath)) return null;
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as { projectId?: unknown };
    if (
      typeof raw.projectId !== 'string' ||
      !raw.projectId.trim() ||
      raw.projectId.includes('remixed-project-id')
    ) {
      return null;
    }
    return raw.projectId.trim();
  } catch {
    return null;
  }
}

async function defaultFirebaseTokenVerifier(idToken: string): Promise<DecodedTokenClaims> {
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim() || loadProjectIdFromAppletConfig();
  if (!projectId) {
    throw new Error('Firebase projectId is not configured on server');
  }
  const app = getApps().length > 0 ? getApp() : initializeApp({ projectId });
  // Stateless JWT verification only (does not require IAM privileges on Starter Tier projects)
  const decoded = await getAuth(app).verifyIdToken(idToken);
  return {
    uid: decoded.uid,
    email: decoded.email,
    email_verified: Boolean(decoded.email_verified),
    role: decoded.role,
    admin: decoded.admin,
  };
}

export function setAuthTokenVerifierForTests(verifier: AuthTokenVerifierFn | null): void {
  customVerifierForTests = verifier;
}

export function resetAuthStateForTests(): void {
  customVerifierForTests = null;
  bootstrapAdminEmail = null;
}

function getConfiguredAdminEmails(): Set<string> {
  const raw = process.env.ADMIN_EMAILS?.trim() ?? '';
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.includes('@'))
  );
}

export function resolveUserRole(decoded: DecodedTokenClaims): AuthRole {
  if (!decoded.email_verified) {
    return 'VIEWER';
  }
  const normalizedEmail = decoded.email?.trim().toLowerCase() ?? null;
  if (decoded.admin === true || String(decoded.role).toUpperCase() === 'ADMIN') {
    return 'ADMIN';
  }

  const configuredAdmins = getConfiguredAdminEmails();
  if (configuredAdmins.size > 0) {
    return normalizedEmail && configuredAdmins.has(normalizedEmail) ? 'ADMIN' : 'OPERATOR';
  }

  // First verified operator in absence of ADMIN_EMAILS acts as workspace admin; additional users default to OPERATOR
  if (normalizedEmail) {
    if (!bootstrapAdminEmail) {
      bootstrapAdminEmail = normalizedEmail;
      return 'ADMIN';
    }
    if (bootstrapAdminEmail === normalizedEmail) {
      return 'ADMIN';
    }
  }
  return 'OPERATOR';
}

export async function verifyBearerTokenHeader(authHeader: string | undefined): Promise<VerifiedAuthUser | null> {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) return null;
  const token = match[1].trim();
  if (token.length < 16 || token.length > 8192) return null;

  const verifier = customVerifierForTests ?? defaultFirebaseTokenVerifier;
  const decoded = await verifier(token);
  if (!decoded || typeof decoded.uid !== 'string' || !decoded.uid.trim()) {
    return null;
  }

  return {
    uid: decoded.uid.trim(),
    email: typeof decoded.email === 'string' ? decoded.email.trim() : null,
    emailVerified: Boolean(decoded.email_verified),
    role: resolveUserRole(decoded),
  };
}

/**
 * Optional authentication parser: verifies Bearer token when present and populates req.authUser.
 * Never trusts client-supplied x-user-id / role headers.
 */
export async function attachOptionalAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    req.authUser = await verifyBearerTokenHeader(req.headers.authorization);
  } catch {
    req.authUser = null;
  }
  next();
}

/**
 * Mandatory server-side Firebase ID Token authentication middleware.
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !/^Bearer\s+/i.test(authHeader)) {
    recordSecurityAuditEvent({
      eventType: 'AUTH_REJECTED',
      severity: 'WARN',
      ip: req.ip,
      method: req.method,
      path: req.originalUrl,
      outcome: 'BLOCKED',
      detail: 'Missing Authorization Bearer token',
    });
    res.status(401).json({
      error: 'Authentication required. Sign in with a verified Google account to perform this operation.',
      code: 'AUTH_REQUIRED',
    });
    return;
  }

  try {
    const user = await verifyBearerTokenHeader(authHeader);
    if (!user) {
      recordSecurityAuditEvent({
        eventType: 'AUTH_REJECTED',
        severity: 'WARN',
        ip: req.ip,
        method: req.method,
        path: req.originalUrl,
        outcome: 'BLOCKED',
        detail: 'Empty or malformed Firebase ID token',
      });
      res.status(401).json({
        error: 'Invalid authentication token.',
        code: 'INVALID_TOKEN',
      });
      return;
    }

    if (!user.emailVerified) {
      recordSecurityAuditEvent({
        eventType: 'RBAC_DENIED',
        severity: 'WARN',
        actorUid: user.uid,
        actorEmail: user.email,
        actorRole: user.role,
        ip: req.ip,
        method: req.method,
        path: req.originalUrl,
        outcome: 'BLOCKED',
        detail: 'Account email is not verified',
      });
      res.status(403).json({
        error: 'Verified email address required for protected operations.',
        code: 'EMAIL_NOT_VERIFIED',
      });
      return;
    }

    req.authUser = user;
    next();
  } catch (err) {
    recordSecurityAuditEvent({
      eventType: 'AUTH_REJECTED',
      severity: 'WARN',
      ip: req.ip,
      method: req.method,
      path: req.originalUrl,
      outcome: 'BLOCKED',
      detail: err instanceof Error ? `Firebase token verification failed: ${err.message}` : 'Token verification failed',
    });
    res.status(401).json({
      error: 'Authentication token expired or invalid. Please sign in again.',
      code: 'INVALID_TOKEN',
    });
  }
}

/**
 * Role-based authorization middleware enforcing verified server-side roles.
 */
export function requireRole(allowedRoles: AuthRole[]) {
  const allowed = new Set<AuthRole>(allowedRoles);
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    await requireAuth(req, res, () => {
      const user = req.authUser;
      if (!user || !allowed.has(user.role)) {
        recordSecurityAuditEvent({
          eventType: 'RBAC_DENIED',
          severity: 'HIGH',
          actorUid: user?.uid ?? null,
          actorEmail: user?.email ?? null,
          actorRole: user?.role ?? null,
          ip: req.ip,
          method: req.method,
          path: req.originalUrl,
          outcome: 'BLOCKED',
          detail: `Role ${user?.role ?? 'NONE'} denied access (required: ${allowedRoles.join('|')})`,
        });
        res.status(403).json({
          error: 'Insufficient permissions for this sensitive operation.',
          code: 'FORBIDDEN',
        });
        return;
      }
      next();
    });
  };
}
