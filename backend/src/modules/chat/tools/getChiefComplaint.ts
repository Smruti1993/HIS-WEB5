/**
 * tools/getChiefComplaint.ts
 *
 * Fetches the chief complaint (from `clinical_notes` where note_type = 'Chief Complaint'
 * and/or `appointments.symptoms`) for a patient's latest or dated appointment.
 */
import { supabaseAdmin } from '../../../lib/supabase';

export interface GetChiefComplaintOptions {
  patientId: string;
  date?: string; // YYYY-MM-DD optional
}

export interface ChiefComplaintResult {
  appointmentId: string | null;
  date: string | null;
  doctor: string | null;
  complaints: string[];
  recorded: boolean;
}

export async function getChiefComplaint(
  options: GetChiefComplaintOptions
): Promise<ChiefComplaintResult> {
  const { patientId, date } = options;
  if (!patientId) {
    throw new Error('patient_id is required');
  }

  let aptQuery = supabaseAdmin
    .from('appointments')
    .select('id, date, time, symptoms, doctor_id')
    .eq('patient_id', patientId);

  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
    aptQuery = aptQuery.eq('date', date.trim());
  }

  const { data: appointments, error: aptError } = await aptQuery
    .order('date', { ascending: false })
    .order('time', { ascending: false })
    .limit(1);

  if (aptError) {
    console.error('[getChiefComplaint] Appointments query error:', aptError.message);
    throw new Error(`Failed to fetch chief complaint: ${aptError.message}`);
  }

  if (!appointments || appointments.length === 0) {
    return {
      appointmentId: null,
      date: date || null,
      doctor: null,
      complaints: [],
      recorded: false,
    };
  }

  const apt = appointments[0];

  // Lookup doctor name
  let doctorName: string | null = null;
  if (apt.doctor_id) {
    const { data: doc } = await supabaseAdmin
      .from('employees')
      .select('first_name, last_name')
      .eq('id', apt.doctor_id)
      .maybeSingle();
    if (doc) {
      doctorName = `Dr. ${doc.first_name || ''} ${doc.last_name || ''}`.trim();
    }
  }

  // Lookup Chief Complaint notes in clinical_notes
  const { data: notes, error: notesErr } = await supabaseAdmin
    .from('clinical_notes')
    .select('description, recorded_at')
    .eq('appointment_id', apt.id)
    .ilike('note_type', 'Chief Complaint')
    .order('recorded_at', { ascending: false });

  if (notesErr) {
    console.warn('[getChiefComplaint] clinical_notes warning:', notesErr.message);
  }

  const complaints: string[] = [];

  if (apt.symptoms && String(apt.symptoms).trim()) {
    complaints.push(String(apt.symptoms).trim().slice(0, 300));
  }

  (notes || []).forEach((n: any) => {
    const desc = (n.description || '').trim();
    if (desc && !complaints.includes(desc)) {
      complaints.push(desc.slice(0, 400));
    }
  });

  return {
    appointmentId: apt.id,
    date: apt.date,
    doctor: doctorName,
    complaints,
    recorded: complaints.length > 0,
  };
}

