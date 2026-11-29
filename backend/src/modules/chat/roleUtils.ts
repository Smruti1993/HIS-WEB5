/**
 * roleUtils.ts
 *
 * Single source of truth for normalizing user role strings across
 * resolveChatUser, toolExecutor, tools, and chat.controller.
 */

export type CanonicalRole =
  | 'administrator'
  | 'doctor'
  | 'nurse'
  | 'receptionist'
  | 'lab';

const ROLE_ALIASES: Record<string, CanonicalRole> = {
  admin: 'administrator',
  administrator: 'administrator',
  doctor: 'doctor',
  nurse: 'nurse',
  receptionist: 'receptionist',
  lab: 'lab',
  'lab-report': 'lab',
  'lab user': 'lab',
};

export function normalizeRole(rawRole?: string | null): CanonicalRole | 'unknown' {
  const key = (rawRole || '').trim().toLowerCase();
  return ROLE_ALIASES[key] ?? 'unknown';
}

