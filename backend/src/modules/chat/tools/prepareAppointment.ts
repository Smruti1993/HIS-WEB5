/**
 * tools/prepareAppointment.ts
 *
 * Validates slot availability, patient, and doctor details.
 * Creates a server-side pending action in pendingActionStore.
 * DOES NOT write to the database!
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { getTodayIST } from './getDashboardStats';
import { savePendingAction, PendingAction } from '../pendingActionStore';

export interface PrepareAppointmentOptions {
  patientId: string;
  doctorId: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
  userId: string; // DB user ID executing the prepare request
}

export async function prepareAppointment(
  options: PrepareAppointmentOptions
): Promise<{ summary: Record<string, unknown>; pendingAction: PendingAction }> {
  const { patientId, doctorId, date, time, userId } = options;

  if (!patientId || !doctorId || !date || !time) {
    throw new Error('patient_id, doctor_id, date, and time are all required.');
  }

  const cleanDate = date.trim();
  const cleanTime = time.trim().slice(0, 5);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    throw new Error('date must be in YYYY-MM-DD format.');
  }

  if (!/^\d{2}:\d{2}$/.test(cleanTime)) {
    throw new Error('time must be in HH:MM format (24-hour).');
  }

  // 1. Verify date and time are not in the past (IST)
  const todayIST = getTodayIST();
  if (cleanDate < todayIST) {
    throw new Error(`Cannot book an appointment for a past date (${cleanDate}). Today is ${todayIST}.`);
  }
  if (cleanDate === todayIST) {
    const currentISTTime = new Date().toLocaleTimeString('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const [ch, cm] = currentISTTime.split(':').map(Number);
    const [th, tm] = cleanTime.split(':').map(Number);
    if ((th || 0) * 60 + (tm || 0) <= (ch || 0) * 60 + (cm || 0)) {
      throw new Error(`Cannot book a past time slot (${cleanTime}) for today. Current time is ${currentISTTime} IST.`);
    }
  }

  // 2. Verify Patient Exists
  const { data: patient, error: pErr } = await supabaseAdmin
    .from('patients')
    .select('id, first_name, last_name')
    .eq('id', patientId)
    .maybeSingle();

  if (pErr || !patient) {
    throw new Error(`Patient not found with ID: ${patientId}`);
  }
  const patientName = `${patient.first_name || ''} ${patient.last_name || ''}`.trim();

  // 3. Verify Doctor Exists and is Active
  const { data: doctor, error: dErr } = await supabaseAdmin
    .from('employees')
    .select('id, first_name, last_name, department_id, status')
    .eq('id', doctorId)
    .maybeSingle();

  if (dErr || !doctor) {
    throw new Error(`Doctor not found with ID: ${doctorId}`);
  }
  if ((doctor.status || '').toLowerCase() !== 'active') {
    throw new Error(`Dr. ${doctor.first_name || ''} ${doctor.last_name || ''}`.trim() + ' is currently inactive.');
  }
  const doctorName = `Dr. ${doctor.first_name || ''} ${doctor.last_name || ''}`.trim();
  let departmentName = 'General';
  const departmentId = doctor.department_id || undefined;

  if (departmentId) {
    const { data: dept } = await supabaseAdmin
      .from('departments')
      .select('name')
      .eq('id', departmentId)
      .maybeSingle();
    if (dept?.name) departmentName = dept.name;
  }

  // 4. Verify Doctor has availability on that day & time (prefer doctor_schedules, fallback to doctor_availability)
  const [y, m, d] = cleanDate.split('-').map(Number);
  const targetDate = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const dayIndex = targetDate.getUTCDay();
  const dayOfWeek = targetDate.toLocaleDateString('en-US', {
    weekday: 'long',
    timeZone: 'Asia/Kolkata',
  });

  const { data: schedRows } = await supabaseAdmin
    .from('doctor_schedules')
    .select('day_of_week, start_time, slot_type, is_active')
    .eq('doctor_id', doctorId)
    .eq('is_active', true);

  if (schedRows && schedRows.length > 0) {
    const matchingSlot = schedRows.find(
      (s: any) =>
        (Number(s.day_of_week) === dayIndex ||
          String(s.day_of_week).trim().toLowerCase() === dayOfWeek.toLowerCase()) &&
        (!s.slot_type || String(s.slot_type).toLowerCase() === 'available') &&
        String(s.start_time || '').slice(0, 5) === cleanTime
    );
    if (!matchingSlot) {
      throw new Error(`${doctorName} does not have an available slot at ${cleanTime} on ${dayOfWeek}s.`);
    }
  } else {
    const { data: allAvail } = await supabaseAdmin
      .from('doctor_availability')
      .select('day_of_week, start_time, end_time')
      .eq('doctor_id', doctorId);

    const availabilities = (allAvail || []).filter(
      (b: any) =>
        Number(b.day_of_week) === dayIndex ||
        String(b.day_of_week).trim().toLowerCase() === dayOfWeek.toLowerCase()
    );

    if (!availabilities || availabilities.length === 0) {
      throw new Error(`${doctorName} does not have clinic hours on ${dayOfWeek}s.`);
    }
  }

  // 5. Check if the slot is currently free in appointments
  const { data: existingBooking } = await supabaseAdmin
    .from('appointments')
    .select('id, status')
    .eq('doctor_id', doctorId)
    .eq('date', cleanDate)
    .eq('time', cleanTime)
    .neq('status', 'Cancelled')
    .maybeSingle();

  if (existingBooking) {
    throw new Error(`The slot ${cleanTime} on ${cleanDate} is already booked for ${doctorName}. Please select another time.`);
  }

  // 5b. Check if the patient already has an active appointment at that date & time
  const { data: patientConflict } = await supabaseAdmin
    .from('appointments')
    .select('id')
    .eq('patient_id', patientId)
    .eq('date', cleanDate)
    .eq('time', cleanTime)
    .neq('status', 'Cancelled')
    .maybeSingle();

  if (patientConflict) {
    throw new Error(`${patientName} already has an appointment booked on ${cleanDate} at ${cleanTime}.`);
  }

  // 6. Save in pendingActionStore
  const pendingAction = savePendingAction({
    userId,
    patientId,
    patientName,
    doctorId,
    doctorName,
    departmentId,
    department: departmentName,
    date: cleanDate,
    time: cleanTime,
  });

  return {
    summary: {
      actionId: pendingAction.id,
      patient: patientName,
      doctor: doctorName,
      department: departmentName,
      date: cleanDate,
      time: cleanTime,
      expiresInMinutes: 5,
      instruction: 'The appointment has been prepared. Please prompt the user to click the Confirm button on the screen to finalize booking.',
    },
    pendingAction,
  };
}

