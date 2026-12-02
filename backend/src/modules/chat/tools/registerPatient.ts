/**
 * tools/registerPatient.ts
 *
 * Helpers for chat-guided patient registration:
 *  - Indian 10-digit mobile normalization & validation
 *  - Duplicate detection (same phone, or same name + DOB)
 *  - PendingAction creation (actual insert happens ONLY in /confirm-action)
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { savePendingAction, PendingAction } from '../pendingActionStore';

export interface DuplicatePatientMatch {
  id: string;
  name: string;
  dob: string | null;
  phoneLast4: string;
}

export function normalizeIndianMobile(raw: string): string | null {
  const digits = (raw || '').replace(/[\s\-().+]/g, '');
  let clean = digits;
  if (clean.startsWith('91') && clean.length === 12) {
    clean = clean.slice(2);
  } else if (clean.startsWith('0') && clean.length === 11) {
    clean = clean.slice(1);
  }
  if (/^[6-9]\d{9}$/.test(clean)) {
    return clean;
  }
  return null;
}

function sanitizePostgrestEq(val: string): string {
  return (val || '').replace(/[,()'"\\%_]/g, ' ').replace(/\s+/g, ' ').trim();
}

export async function findDuplicatePatients(params: {
  firstName: string;
  lastName: string;
  dob: string;
  phone: string;
}): Promise<DuplicatePatientMatch[]> {
  const { firstName, lastName, dob, phone } = params;
  const safeFirst = sanitizePostgrestEq(firstName);
  const safeLast = sanitizePostgrestEq(lastName);
  const last4 = phone.slice(-4);

  const orClauses: string[] = [
    `phone.eq.${phone}`,
    `phone.eq.0${phone}`,
    `phone.eq.+91${phone}`,
    `phone.ilike.%${phone}%`,
  ];
  if (safeFirst && safeLast && /^\d{4}-\d{2}-\d{2}$/.test(dob)) {
    orClauses.push(`and(first_name.ilike.${safeFirst},last_name.ilike.${safeLast},dob.eq.${dob})`);
  }

  const { data, error } = await supabaseAdmin
    .from('patients')
    .select('id, first_name, last_name, dob, phone')
    .or(orClauses.join(','))
    .limit(5);

  if (error) {
    throw new Error(`Duplicate patient check failed: ${error.message}`);
  }

  return (data || []).map((p: any) => ({
    id: p.id,
    name: `${p.first_name || ''} ${p.last_name || ''}`.trim(),
    dob: p.dob || null,
    phoneLast4: p.phone ? String(p.phone).slice(-4) : last4,
  }));
}

export function prepareRegisterPatient(params: {
  userId: string;
  firstName: string;
  lastName: string;
  dob: string;
  gender: 'Male' | 'Female' | 'Other';
  phone: string;
  overrideDuplicate?: boolean;
}): PendingAction {
  return savePendingAction({
    type: 'register_patient',
    userId: params.userId,
    patientId: '',
    patientName: `${params.firstName} ${params.lastName}`.trim(),
    doctorId: '',
    doctorName: '',
    date: '',
    time: '',
    firstName: params.firstName,
    lastName: params.lastName,
    dob: params.dob,
    gender: params.gender,
    phone: params.phone,
    overrideDuplicate: Boolean(params.overrideDuplicate),
  });
}

