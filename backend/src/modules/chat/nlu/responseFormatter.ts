/**
 * nlu/responseFormatter.ts
 *
 * Formats tool outputs into short natural sentences + markdown tables/lists
 * along with next-step buttons.
 */
import { normalizeRole } from '../roleUtils';
import { formatDisplayDate, formatDisplayTime } from './dateTimeParser';
import { ChiefComplaintResult } from '../tools/getChiefComplaint';

export interface ChatButton {
  label: string;
  action: Record<string, unknown>;
  variant?: 'primary' | 'secondary' | 'danger';
}

export function getMainButtons(role?: string): ChatButton[] {
  const canonical = normalizeRole(role || '');
  const canRegister = ['administrator', 'receptionist', 'nurse'].includes(canonical);
  const buttons: ChatButton[] = [
    { label: "Today's appointments", action: { type: 'TODAY_APPOINTMENTS' } },
    { label: 'List doctors', action: { type: 'LIST_DOCTORS' } },
    { label: 'Dashboard stats', action: { type: 'DASHBOARD_STATS' } },
  ];
  if (canRegister) {
    buttons.push({ label: 'Register patient', action: { type: 'START_REGISTRATION' } });
  }
  buttons.push({ label: 'Help', action: { type: 'HELP' } });
  return buttons;
}

export function getPatientCardButtons(patientId: string, role: string): ChatButton[] {
  const canonical = normalizeRole(role);
  const buttons: ChatButton[] = [
    { label: 'Vitals', action: { type: 'VIEW_VITALS', patientId } },
    { label: 'Allergies', action: { type: 'VIEW_ALLERGIES', patientId } },
    { label: 'Visits', action: { type: 'VIEW_VISITS', patientId } },
    { label: 'Chief complaint', action: { type: 'VIEW_CHIEF_COMPLAINT', patientId } },
  ];

  // Lab role cannot book appointments
  if (canonical !== 'lab') {
    buttons.push({
      label: 'Book appointment',
      action: { type: 'START_BOOKING', patientId },
      variant: 'primary',
    });
  }

  return buttons;
}

export function formatPatientCard(summary: Record<string, unknown>, role: string): {
  reply: string;
  buttons: ChatButton[];
} {
  const patientId = String(summary.patientId || '');
  const name = String(summary.name || 'Patient');
  const age = summary.age !== undefined ? String(summary.age) : 'Unknown';
  const gender = String(summary.gender || 'Unknown');

  let lastVisitText = 'No prior visits recorded';
  if (summary.lastVisit && typeof summary.lastVisit === 'object') {
    const lv = summary.lastVisit as Record<string, unknown>;
    lastVisitText = `${formatDisplayDate(String(lv.date || ''))} (${String(lv.status || 'Scheduled')})`;
  }

  const reply = [
    `Here is the patient summary for **${name}**:`,
    `- **Age / Gender:** ${age} yrs / ${gender}`,
    `- **Last Visit:** ${lastVisitText}`,
  ].join('\n');

  return {
    reply,
    buttons: getPatientCardButtons(patientId, role),
  };
}

export function formatVitals(
  patientName: string,
  patientId: string,
  vitals: Array<Record<string, unknown>>,
  role: string
): { reply: string; buttons: ChatButton[] } {
  const buttons = getPatientCardButtons(patientId, role);
  if (!vitals || vitals.length === 0) {
    return {
      reply: `No vital signs recorded for **${patientName}**.`,
      buttons,
    };
  }

  const isReceptionist = normalizeRole(role) === 'receptionist';
  const lines: string[] = [`Here are the recent vitals for **${patientName}**:`, ''];

  if (isReceptionist) {
    lines.push('| Date | BP | Pulse | Temp |');
    lines.push('| :--- | :--- | :--- | :--- |');
    for (const v of vitals) {
      const dt = v.recordedAt ? formatDisplayDate(String(v.recordedAt).slice(0, 10)) : 'N/A';
      lines.push(`| ${dt} | ${v.bloodPressure} | ${v.pulse} | ${v.temperature} |`);
    }
    lines.push('');
    lines.push('_Note: SpO2, weight, height, and BMI are restricted to clinical staff._');
  } else {
    lines.push('| Date | BP | Pulse | Temp | SpO2 | Weight |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const v of vitals) {
      const dt = v.recordedAt ? formatDisplayDate(String(v.recordedAt).slice(0, 10)) : 'N/A';
      lines.push(
        `| ${dt} | ${v.bloodPressure} | ${v.pulse} | ${v.temperature} | ${v.spo2 || 'N/A'} | ${v.weight || 'N/A'} |`
      );
    }
  }

  return { reply: lines.join('\n'), buttons };
}

export function formatAllergies(
  patientName: string,
  patientId: string,
  allergies: Array<Record<string, unknown>>,
  role: string
): { reply: string; buttons: ChatButton[] } {
  const buttons = getPatientCardButtons(patientId, role);
  if (!allergies || allergies.length === 0) {
    return {
      reply: `No active allergies recorded for **${patientName}**.`,
      buttons,
    };
  }

  const lines = [`Here are the recorded allergies for **${patientName}**:`, ''];
  lines.push('| Allergen | Severity | Reaction | Status |');
  lines.push('| :--- | :--- | :--- | :--- |');
  for (const a of allergies) {
    const reaction = String(a.reaction || 'Not specified').replace(/^\[DATA:\s*|\]$/g, '');
    lines.push(`| ${a.allergen} | ${a.severity} | ${reaction} | ${a.status} |`);
  }

  return { reply: lines.join('\n'), buttons };
}

export function formatVisits(
  patientName: string,
  patientId: string,
  visits: Array<Record<string, unknown>>,
  role: string
): { reply: string; buttons: ChatButton[] } {
  const buttons = getPatientCardButtons(patientId, role);
  if (!visits || visits.length === 0) {
    return {
      reply: `No visits recorded for **${patientName}**.`,
      buttons,
    };
  }

  const lines = [`Here are the recent visits for **${patientName}**:`, ''];
  lines.push('| Date | Time | Doctor | Department | Status |');
  lines.push('| :--- | :--- | :--- | :--- | :--- |');
  for (const v of visits) {
    lines.push(
      `| ${formatDisplayDate(String(v.date || ''))} | ${formatDisplayTime(String(v.time || ''))} | ${v.doctor} | ${v.department} | ${v.status} |`
    );
  }

  const hasRedacted = visits.some((v) => v.clinicalNotesRedacted);
  if (hasRedacted) {
    lines.push('');
    lines.push('_Clinical notes and diagnoses are restricted to medical personnel._');
  }

  return { reply: lines.join('\n'), buttons };
}

export function formatChiefComplaint(
  patientName: string,
  patientId: string,
  result: ChiefComplaintResult,
  role: string
): { reply: string; buttons: ChatButton[] } {
  const buttons = getPatientCardButtons(patientId, role);

  if (!result.appointmentId) {
    const datePart = result.date ? ` on ${formatDisplayDate(result.date)}` : '';
    return {
      reply: `No appointment found for **${patientName}**${datePart}. Chief complaint: **none recorded**.`,
      buttons,
    };
  }

  if (!result.recorded || result.complaints.length === 0) {
    return {
      reply: `For **${patientName}** (${formatDisplayDate(result.date)}), chief complaint: **none recorded**.`,
      buttons,
    };
  }

  const list = result.complaints.map((c) => `- ${c}`).join('\n');
  return {
    reply: `Chief complaint for **${patientName}** (${formatDisplayDate(result.date)}${result.doctor ? `, ${result.doctor}` : ''}):\n${list}`,
    buttons,
  };
}

export function formatDoctors(
  doctors: Array<Record<string, unknown>>,
  departmentFilter?: string,
  role?: string
): { reply: string; buttons: ChatButton[] } {
  const buttons = getMainButtons(role);
  if (!doctors || doctors.length === 0) {
    const deptText = departmentFilter ? ` in **${departmentFilter}**` : '';
    return {
      reply: `No active doctors found${deptText}.`,
      buttons,
    };
  }

  const deptText = departmentFilter ? ` in **${departmentFilter}**` : '';
  const lines = [`Found ${doctors.length} active doctor(s)${deptText}:`, ''];
  lines.push('| Doctor | Department | Specialization |');
  lines.push('| :--- | :--- | :--- |');
  for (const d of doctors) {
    lines.push(`| ${d.name} | ${d.department} | ${d.specialization} |`);
  }

  return { reply: lines.join('\n'), buttons };
}

export function formatDashboardStats(
  stats: Record<string, unknown>,
  mode: 'today' | 'dashboard',
  role?: string
): { reply: string; buttons: ChatButton[] } {
  const buttons = getMainButtons(role);
  const dateDisplay = formatDisplayDate(String(stats.date || ''));

  if (stats.accessNotice) {
    const lines = [
      mode === 'today'
        ? `Today's appointments summary (**${dateDisplay}**):`
        : `Clinic summary for **${dateDisplay}**:`,
      `- **Appointments Today:** ${stats.appointmentsToday}`,
      `- **Scheduled:** ${stats.scheduledAppointments} | **Completed:** ${stats.completedAppointments}`,
      `- **Active Doctors:** ${stats.activeDoctors}`,
    ];
    return { reply: lines.join('\n'), buttons };
  }

  const lines = [
    mode === 'today'
      ? `Today's appointments summary (**${dateDisplay}**):`
      : `Hospital dashboard summary (**${dateDisplay}**):`,
    `- **Total Appointments Today:** ${stats.totalAppointmentsToday}`,
    `- **Active Doctors:** ${stats.activeDoctorsCount}`,
    `- **Total Registered Patients:** ${stats.totalRegisteredPatients}`,
  ];

  const byDept = stats.appointmentsByDepartment as Record<string, number> | undefined;
  if (byDept && Object.keys(byDept).length > 0) {
    lines.push('- **By Department:** ' + Object.entries(byDept).map(([k, v]) => `${k}: ${v}`).join(', '));
  }

  return { reply: lines.join('\n'), buttons };
}

