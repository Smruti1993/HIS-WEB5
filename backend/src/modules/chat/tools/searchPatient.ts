/**
 * tools/searchPatient.ts
 *
 * Search patients by name (single word or "First Last"),
 * phone number, or exact patient UUID.
 * Clamped to 5 matches max.
 */
import { supabaseAdmin } from '../../../lib/supabase';

export interface SearchPatientResult {
  id: string;
  name: string;
  dob: string | null;
  age: number | string;
  gender: string;
  phone: string;
}

function sanitizePostgrestLike(input: string): string {
  // Remove PostgREST .or() syntax characters (, ) ( ' ") and escape LIKE wildcards (% _ \)
  return input
    .replace(/[,()'"\\]/g, ' ')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function searchPatient(query: string): Promise<SearchPatientResult[] | { message: string }> {
  const cleanQuery = (query || '').trim();
  if (cleanQuery.length < 2) {
    return { message: 'Search query must be at least 2 characters long.' };
  }

  // Check if query is a UUID or numeric patient ID (e.g. 13-digit timestamp ID)
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanQuery);
  const isNumericPatientId = /^\d{11,16}$/.test(cleanQuery);
  const mobileDigits = cleanQuery.replace(/[\s\-().+]/g, '').replace(/^(?:91(?=\d{10}$)|0(?=\d{10}$))/, '');
  const isMobile = /^[6-9]\d{9}$/.test(mobileDigits);

  let queryBuilder = supabaseAdmin
    .from('patients')
    .select('id, first_name, last_name, dob, gender, phone');

  if (isUuid || isNumericPatientId) {
    queryBuilder = queryBuilder.eq('id', cleanQuery);
  } else if (isMobile) {
    queryBuilder = queryBuilder.or(
      `phone.eq.${mobileDigits},phone.eq.0${mobileDigits},phone.eq.+91${mobileDigits},phone.ilike.%${mobileDigits}%`
    );
  } else {
    const safeQuery = sanitizePostgrestLike(cleanQuery);
    if (safeQuery.length < 2) {
      return [];
    }
    const words = safeQuery.split(/\s+/).filter(Boolean);
    if (words.length >= 2) {
      // Multiple words: e.g. "SM RR" or "John Doe" -> match first_name & last_name
      queryBuilder = queryBuilder.or(
        `and(first_name.ilike.%${words[0]}%,last_name.ilike.%${words[1]}%),and(first_name.ilike.%${words[1]}%,last_name.ilike.%${words[0]}%),first_name.ilike.%${safeQuery}%,last_name.ilike.%${safeQuery}%,phone.ilike.%${safeQuery}%`
      );
    } else {
      // Single word
      queryBuilder = queryBuilder.or(
        `first_name.ilike.%${safeQuery}%,last_name.ilike.%${safeQuery}%,phone.ilike.%${safeQuery}%`
      );
    }
  }

  const { data, error } = await queryBuilder.limit(5);

  if (error) {
    console.error('[searchPatient] DB error:', error.message);
    throw new Error(`Failed to search patients: ${error.message}`);
  }

  if (!data || data.length === 0) {
    return [];
  }

  return data.map((p: any) => {
    let age: number | string = 'Unknown';
    if (p.dob) {
      const birth = new Date(p.dob);
      if (!isNaN(birth.getTime())) {
        const diff = Date.now() - birth.getTime();
        age = Math.floor(diff / (1000 * 60 * 60 * 24 * 365.25));
      }
    }

    return {
      id: p.id,
      name: `${p.first_name || ''} ${p.last_name || ''}`.trim(),
      dob: p.dob || null,
      age,
      gender: p.gender || 'Unknown',
      phone: p.phone ? `${p.phone.slice(0, 3)}****${p.phone.slice(-3)}` : 'N/A',
    };
  });
}

export async function searchPatientByDobAndName(dob: string, nameQuery?: string): Promise<SearchPatientResult[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
    return [];
  }
  let q = supabaseAdmin
    .from('patients')
    .select('id, first_name, last_name, dob, gender, phone')
    .eq('dob', dob);

  const safeName = sanitizePostgrestLike(nameQuery || '');
  if (safeName.length >= 2) {
    const words = safeName.split(/\s+/).filter(Boolean);
    if (words.length >= 2) {
      q = q.or(
        `and(first_name.ilike.%${words[0]}%,last_name.ilike.%${words[1]}%),and(first_name.ilike.%${words[1]}%,last_name.ilike.%${words[0]}%),first_name.ilike.%${safeName}%,last_name.ilike.%${safeName}%`
      );
    } else {
      q = q.or(`first_name.ilike.%${safeName}%,last_name.ilike.%${safeName}%`);
    }
  }

  const { data, error } = await q.limit(5);
  if (error) {
    throw new Error(`Failed to search patients by DOB: ${error.message}`);
  }
  return (data || []).map((p: any) => {
    let age: number | string = 'Unknown';
    if (p.dob) {
      const birth = new Date(p.dob);
      if (!isNaN(birth.getTime())) {
        age = Math.floor((Date.now() - birth.getTime()) / (1000 * 60 * 60 * 24 * 365.25));
      }
    }
    return {
      id: p.id,
      name: `${p.first_name || ''} ${p.last_name || ''}`.trim(),
      dob: p.dob || null,
      age,
      gender: p.gender || 'Unknown',
      phone: p.phone ? `${p.phone.slice(0, 3)}****${p.phone.slice(-3)}` : 'N/A',
    };
  });
}
