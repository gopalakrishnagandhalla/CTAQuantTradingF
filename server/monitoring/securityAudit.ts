import crypto from 'crypto';
import { redactSensitiveTokens } from '../providers/http.ts';

export type SecurityAuditEventType =
  | 'AUTH_REJECTED'
  | 'RBAC_DENIED'
  | 'RATE_LIMIT_EXCEEDED'
  | 'CLOUD_RESTORE_EXECUTED'
  | 'CONFIG_MODIFIED'
  | 'WORKER_CONTROL'
  | 'TELEGRAM_ACTION'
  | 'WS_ORIGIN_BLOCKED'
  | 'INVALID_INPUT_BLOCKED';

export interface SecurityAuditEvent {
  id: string;
  timestamp: string;
  eventType: SecurityAuditEventType;
  severity: 'INFO' | 'WARN' | 'HIGH';
  actorUid: string | null;
  actorEmail: string | null;
  actorRole: string | null;
  ip: string | null;
  method: string;
  path: string;
  outcome: 'ALLOWED' | 'BLOCKED' | 'FAILED';
  detail: string;
}

const MAX_SECURITY_EVENTS = 250;
const auditRing: SecurityAuditEvent[] = [];

function maskEmail(email: string | null | undefined): string | null {
  if (!email || !email.includes('@')) return null;
  const [local, domain] = email.split('@');
  if (!local || !domain) return null;
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}***@${domain}`;
}

export function recordSecurityAuditEvent(input: {
  eventType: SecurityAuditEventType;
  severity: SecurityAuditEvent['severity'];
  actorUid?: string | null;
  actorEmail?: string | null;
  actorRole?: string | null;
  ip?: string | null;
  method: string;
  path: string;
  outcome: SecurityAuditEvent['outcome'];
  detail: string;
}): SecurityAuditEvent {
  const evt: SecurityAuditEvent = {
    id: `SEC-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    timestamp: new Date().toISOString(),
    eventType: input.eventType,
    severity: input.severity,
    actorUid: input.actorUid ? String(input.actorUid).slice(0, 128) : null,
    actorEmail: maskEmail(input.actorEmail),
    actorRole: input.actorRole ?? null,
    ip: input.ip ? String(input.ip).slice(0, 64) : null,
    method: input.method,
    path: input.path,
    outcome: input.outcome,
    detail: redactSensitiveTokens(input.detail).slice(0, 320),
  };

  auditRing.unshift(evt);
  if (auditRing.length > MAX_SECURITY_EVENTS) {
    auditRing.length = MAX_SECURITY_EVENTS;
  }
  return evt;
}

export function getSecurityAuditLog(limit = 100): SecurityAuditEvent[] {
  const capped = Math.max(1, Math.min(MAX_SECURITY_EVENTS, Math.round(limit)));
  return auditRing.slice(0, capped).map((e) => ({ ...e }));
}

export function resetSecurityAuditForTests(): void {
  auditRing.length = 0;
}
