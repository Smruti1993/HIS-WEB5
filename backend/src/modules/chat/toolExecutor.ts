/**
 * toolExecutor.ts
 *
 * Central dispatcher for all tool calls.
 * Responsibilities:
 *  1. RBAC authorization check based on DB-resolved normalized user role.
 *  2. In-memory caching for read-only tools (30s TTL).
 *  3. Dispatch to tool implementation.
 *  4. Write audit record to `ai_chat_audit` (including path, intent, role, patient_id, masked text).
 */
import { supabaseAdmin } from '../../lib/supabase';
import { ChatUser } from './resolveChatUser';
import { CanonicalRole, normalizeRole } from './roleUtils';
import { buildCacheKey, getCached, setCached } from './toolCache';
import { searchPatient } from './tools/searchPatient';
import { getPatientSummary } from './tools/getPatientSummary';
import { getPatientVisits } from './tools/getPatientVisits';
import { getPatientAllergies } from './tools/getPatientAllergies';
import { getPatientVitals } from './tools/getPatientVitals';
import { getChiefComplaint } from './tools/getChiefComplaint';
import { getDashboardStats } from './tools/getDashboardStats';
import { listDoctors } from './tools/listDoctors';
import { getAvailableSlots } from './tools/getAvailableSlots';
import { prepareAppointment } from './tools/prepareAppointment';
import { PendingAction } from './pendingActionStore';

export type AuditPath = 'rule' | 'button' | 'model' | 'system';

export interface ToolExecutionParams {
  toolName: string;
  args: Record<string, unknown>;
  user: ChatUser;
  userMessage?: string;
  path?: AuditPath;
  intent?: string;
  namesToMask?: string[];
}

export interface ToolExecutionResult {
  data?: unknown;
  error?: string;
  denied?: boolean;
  pendingAction?: PendingAction;
}

// ─── Known Roles & Permissions ────────────────────────────────────────────────

export const PATIENT_REGISTRATION_ROLES: ReadonlySet<string> = new Set([
  'administrator',
  'receptionist',
  'nurse',
]);

const CLINICAL_AND_ADMIN_TOOLS = new Set([
  'search_patient',
  'get_patient_summary',
  'get_patient_visits',
  'get_patient_allergies',
  'get_patient_vitals',
  'get_chief_complaint',
  'list_doctors',
  'get_available_slots',
  'get_dashboard_stats',
  'prepare_appointment',
]);

const ALLOWED_TOOLS_BY_ROLE: Record<CanonicalRole, Set<string>> = {
  administrator: new Set([...CLINICAL_AND_ADMIN_TOOLS, 'register_patient']),
  doctor: CLINICAL_AND_ADMIN_TOOLS,
  nurse: new Set([...CLINICAL_AND_ADMIN_TOOLS, 'register_patient']),
  receptionist: new Set([
    'search_patient',
    'get_patient_summary',
    'get_patient_visits',     // symptoms/notes/diagnoses redacted internally
    'get_patient_allergies',  // allowed per RBAC decision
    'get_patient_vitals',     // restricted to BP, pulse, temperature internally
    'get_chief_complaint',    // allowed per RBAC decision
    'list_doctors',
    'get_available_slots',
    'get_dashboard_stats',
    'prepare_appointment',
    'register_patient',
  ]),
  lab: new Set([
    'search_patient',
    'get_patient_summary',
    'get_patient_visits',     // symptoms/notes/diagnoses redacted internally
    'get_patient_vitals',     // full vitals allowed per RBAC decision
    'list_doctors',
    'get_available_slots',
    'get_dashboard_stats',
    // DENIED: get_patient_allergies, get_chief_complaint, prepare_appointment, register_patient
  ]),
};

export function canRoleExecuteTool(rawRole: string, toolName: string): boolean {
  const canonical = normalizeRole(rawRole);
  if (canonical === 'unknown') return false;
  return ALLOWED_TOOLS_BY_ROLE[canonical].has(toolName);
}

// ─── Masking & Audit Logger ───────────────────────────────────────────────────

export function maskNamesInText(text?: string, names?: string[]): string | null {
  if (!text) return null;
  let masked = text.slice(0, 1000);
  // Mask phone numbers (10-digit Indian mobile, optional +91 or leading 0) and DOB dates
  masked = masked.replace(/(?:\+?91[\s-]?)?0?[6-9]\d{9}\b/g, '[PHONE_REDACTED]');
  masked = masked.replace(/\b\d{1,2}[\/\-]\d{1,2}[\/\-](?:19|20)\d{2}\b/g, '[DOB_REDACTED]');
  masked = masked.replace(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g, '[DOB_REDACTED]');
  if (names && names.length > 0) {
    for (const rawName of names) {
      const clean = (rawName || '').trim();
      if (clean.length < 2) continue;
      // Mask full name and individual tokens >= 2 chars
      const parts = [clean, ...clean.split(/\s+/).filter((p) => p.length >= 2)];
      for (const part of parts) {
        const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        masked = masked.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), '[REDACTED]');
      }
    }
  }
  return masked;
}

export async function writeChatAuditLog(params: {
  userId: string;
  role: string;
  userMessage?: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  patientId?: string | null;
  status: 'ok' | 'denied' | 'error';
  path?: AuditPath;
  intent?: string;
  namesToMask?: string[];
}): Promise<void> {
  try {
    const maskedMessage = maskNamesInText(params.userMessage, params.namesToMask);
    const enrichedArgs: Record<string, unknown> = {
      ...params.toolArgs,
      _path: params.path || 'rule',
      _intent: params.intent || params.toolName,
    };

    const isUuid = typeof params.patientId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.patientId);

    const { error } = await supabaseAdmin.from('ai_chat_audit').insert({
      user_id: params.userId,
      role: params.role,
      user_message: maskedMessage,
      tool_name: params.toolName,
      tool_args: {
        ...enrichedArgs,
        ...(params.patientId && !isUuid ? { _patientId: params.patientId } : {}),
      },
      patient_id: isUuid ? params.patientId : null,
      status: params.status,
    });

    if (error) {
      console.warn('[toolExecutor] Audit log write warning:', error.message);
    }
  } catch (err: any) {
    console.warn('[toolExecutor] Audit log exception:', err.message);
  }
}

// ─── Main Executor ────────────────────────────────────────────────────────────

export async function executeTool(params: ToolExecutionParams): Promise<ToolExecutionResult> {
  const { toolName, args, user, userMessage, path = 'rule', intent, namesToMask } = params;
  const canonicalRole = normalizeRole(user.role);

  // Extract patientId for audit log if present
  let patientId: string | null = null;
  if (typeof args.patient_id === 'string' && args.patient_id.length > 10) {
    patientId = args.patient_id;
  }

  // 1. RBAC authorization
  if (canonicalRole === 'unknown' || !ALLOWED_TOOLS_BY_ROLE[canonicalRole].has(toolName)) {
    console.warn(`[toolExecutor] Denied tool '${toolName}' for user '${user.username}' (role: ${user.role})`);

    await writeChatAuditLog({
      userId: user.id,
      role: canonicalRole,
      userMessage,
      toolName,
      toolArgs: args,
      patientId,
      status: 'denied',
      path,
      intent,
      namesToMask,
    });

    return {
      denied: true,
      error: `Access denied. Role '${canonicalRole}' does not have permission to access '${toolName}'.`,
    };
  }

  // 2. Cache check for read-only tools
  const isCacheable = [
    'search_patient',
    'get_patient_summary',
    'get_patient_visits',
    'get_patient_allergies',
    'get_patient_vitals',
    'get_chief_complaint',
    'list_doctors',
    'get_available_slots',
    'get_dashboard_stats',
  ].includes(toolName);

  const cacheKey = isCacheable ? buildCacheKey(`${toolName}:${canonicalRole}`, args) : null;
  if (cacheKey) {
    const cached = getCached(cacheKey);
    if (cached !== null) {
      await writeChatAuditLog({
        userId: user.id,
        role: canonicalRole,
        userMessage,
        toolName,
        toolArgs: args,
        patientId,
        status: 'ok',
        path,
        intent,
        namesToMask,
      });
      return { data: cached };
    }
  }

  // 3. Dispatch to tool handler
  try {
    let resultData: unknown = null;

    switch (toolName) {
      case 'search_patient': {
        const query = String(args.query || '');
        resultData = await searchPatient(query);
        break;
      }

      case 'get_patient_summary': {
        const pId = String(args.patient_id || '');
        resultData = await getPatientSummary(pId);
        break;
      }

      case 'get_patient_visits': {
        const pId = String(args.patient_id || '');
        const limit = typeof args.limit === 'number' ? args.limit : undefined;
        resultData = await getPatientVisits({ patientId: pId, limit, role: canonicalRole });
        break;
      }

      case 'get_patient_allergies': {
        const pId = String(args.patient_id || '');
        resultData = await getPatientAllergies(pId);
        break;
      }

      case 'get_patient_vitals': {
        const pId = String(args.patient_id || '');
        const limit = typeof args.limit === 'number' ? args.limit : undefined;
        resultData = await getPatientVitals({ patientId: pId, limit, role: canonicalRole });
        break;
      }

      case 'get_chief_complaint': {
        const pId = String(args.patient_id || '');
        const dateStr = typeof args.date === 'string' ? args.date : undefined;
        resultData = await getChiefComplaint({ patientId: pId, date: dateStr });
        break;
      }

      case 'list_doctors': {
        const dept = typeof args.department === 'string' ? args.department : undefined;
        resultData = await listDoctors({ department: dept });
        break;
      }

      case 'get_available_slots': {
        const dId = String(args.doctor_id || '');
        const dateStr = String(args.date || '');
        resultData = await getAvailableSlots({ doctorId: dId, date: dateStr });
        break;
      }

      case 'get_dashboard_stats': {
        resultData = await getDashboardStats({ role: canonicalRole });
        break;
      }

      case 'prepare_appointment': {
        const pId = String(args.patient_id || '');
        const dId = String(args.doctor_id || '');
        const dateStr = String(args.date || '');
        const timeStr = String(args.time || '');

        const prep = await prepareAppointment({
          patientId: pId,
          doctorId: dId,
          date: dateStr,
          time: timeStr,
          userId: user.id,
        });

        await writeChatAuditLog({
          userId: user.id,
          role: canonicalRole,
          userMessage,
          toolName,
          toolArgs: args,
          patientId: pId,
          status: 'ok',
          path,
          intent,
          namesToMask,
        });

        return {
          data: prep.summary,
          pendingAction: prep.pendingAction,
        };
      }

      default:
        throw new Error(`Unrecognized tool name: ${toolName}`);
    }

    if (cacheKey && resultData) {
      setCached(cacheKey, resultData);
    }

    await writeChatAuditLog({
      userId: user.id,
      role: canonicalRole,
      userMessage,
      toolName,
      toolArgs: args,
      patientId,
      status: 'ok',
      path,
      intent,
      namesToMask,
    });

    return { data: resultData };
  } catch (err: any) {
    console.error(`[toolExecutor] Error executing tool '${toolName}':`, err.message);

    await writeChatAuditLog({
      userId: user.id,
      role: canonicalRole,
      userMessage,
      toolName,
      toolArgs: args,
      patientId,
      status: 'error',
      path,
      intent,
      namesToMask,
    });

    return { error: `Tool error: ${err.message}` };
  }
}
