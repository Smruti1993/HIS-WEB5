/**
 * nlu/entityResolver.ts
 *
 * Resolves plain-text patient and doctor spans against Supabase using
 * ilike prefilters + LIMIT 5 + fuzzy similarity, and validates UUIDs
 * from untrusted button payloads.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { searchPatient, SearchPatientResult } from '../tools/searchPatient';
import { nameSimilarity } from './fuzzyMatcher';

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const RECORD_ID_REGEX = /^[a-zA-Z0-9_-]{3,64}$/;

export function isValidUuid(id?: unknown): id is string {
  return typeof id === 'string' && RECORD_ID_REGEX.test(id.trim());
}

export interface DoctorCandidate {
  id: string;
  name: string;
  department: string;
  departmentId: string | null;
  specialization: string;
}

export async function resolvePatients(
  query: string
): Promise<{ status: 'none' | 'single' | 'multiple'; matches: SearchPatientResult[] }> {
  const res = await searchPatient(query);
  if (!Array.isArray(res) || res.length === 0) {
    return { status: 'none', matches: [] };
  }
  if (res.length === 1) {
    return { status: 'single', matches: res };
  }

  // Rank by fuzzy similarity; if top match is an exact match and far ahead, still let user choose if close
  const scored = res
    .map((p) => ({ item: p, score: nameSimilarity(query, p.name) }))
    .sort((a, b) => b.score - a.score);

  if (scored[0].score === 1 && scored[1].score < 0.85) {
    return { status: 'single', matches: [scored[0].item] };
  }

  return { status: 'multiple', matches: scored.map((s) => s.item) };
}

export async function resolveDoctors(
  query: string
): Promise<{ status: 'none' | 'single' | 'multiple'; matches: DoctorCandidate[] }> {
  const clean = (query || '')
    .replace(/^(dr\.?|doctor)\s+/i, '')
    .replace(/[,()'"\\]/g, ' ')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length < 2) {
    return { status: 'none', matches: [] };
  }

  const words = clean.split(/\s+/).filter(Boolean);
  let q = supabaseAdmin
    .from('employees')
    .select('id, first_name, last_name, department_id, specialization')
    .ilike('role', '%doctor%')
    .eq('status', 'Active');

  if (words.length >= 2) {
    q = q.or(
      `and(first_name.ilike.%${words[0]}%,last_name.ilike.%${words[1]}%),and(first_name.ilike.%${words[1]}%,last_name.ilike.%${words[0]}%),first_name.ilike.%${clean}%,last_name.ilike.%${clean}%`
    );
  } else {
    q = q.or(`first_name.ilike.%${clean}%,last_name.ilike.%${clean}%`);
  }

  const { data, error } = await q.limit(5);
  if (error) {
    throw new Error(`Failed to search doctors: ${error.message}`);
  }
  if (!data || data.length === 0) {
    return { status: 'none', matches: [] };
  }

  const deptIds = Array.from(new Set(data.map((d: any) => d.department_id).filter(Boolean)));
  const deptMap: Record<string, string> = {};
  if (deptIds.length > 0) {
    const { data: depts } = await supabaseAdmin.from('departments').select('id, name').in('id', deptIds);
    (depts || []).forEach((dp: any) => {
      deptMap[dp.id] = dp.name;
    });
  }

  const candidates: DoctorCandidate[] = data.map((d: any) => ({
    id: d.id,
    name: `Dr. ${d.first_name || ''} ${d.last_name || ''}`.trim(),
    department: (d.department_id && deptMap[d.department_id]) || 'General Medicine',
    departmentId: d.department_id || null,
    specialization: d.specialization || 'General Practice',
  }));

  if (candidates.length === 1) {
    return { status: 'single', matches: candidates };
  }

  const scored = candidates
    .map((c) => ({ item: c, score: nameSimilarity(clean, c.name.replace(/^Dr\.\s+/i, '')) }))
    .sort((a, b) => b.score - a.score);

  if (scored[0].score === 1 && scored[1].score < 0.85) {
    return { status: 'single', matches: [scored[0].item] };
  }

  return { status: 'multiple', matches: scored.map((s) => s.item) };
}

export async function verifyPatientRecord(
  patientId: string
): Promise<{ id: string; name: string } | null> {
  if (!isValidUuid(patientId)) return null;
  const { data, error } = await supabaseAdmin
    .from('patients')
    .select('id, first_name, last_name')
    .eq('id', patientId)
    .maybeSingle();
  if (error || !data) return null;
  return {
    id: data.id,
    name: `${data.first_name || ''} ${data.last_name || ''}`.trim(),
  };
}

export async function verifyDoctorRecord(
  doctorId: string
): Promise<{ id: string; name: string } | null> {
  if (!isValidUuid(doctorId)) return null;
  const { data, error } = await supabaseAdmin
    .from('employees')
    .select('id, first_name, last_name')
    .eq('id', doctorId)
    .ilike('role', '%doctor%')
    .eq('status', 'Active')
    .maybeSingle();
  if (error || !data) return null;
  return {
    id: data.id,
    name: `Dr. ${data.first_name || ''} ${data.last_name || ''}`.trim(),
  };
}
