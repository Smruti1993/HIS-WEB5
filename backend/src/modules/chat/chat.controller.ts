/**
 * chat.controller.ts — Guided Assistant + Rule-based NLU (Phase 1)
 *
 * POST /api/chat
 *   Body:    { text?: string, action?: { type: string, ...params } }
 *   Returns: { reply: string, buttons?: ChatButton[], pendingAction?: PendingAction }
 *
 * POST /api/chat/confirm-action
 *   Finalizes appointment bookings created by prepare_appointment.
 */
import { Response, Router } from 'express';
import { ChatRequest } from './resolveChatUser';
import { normalizeRole } from './roleUtils';
import { supabaseAdmin } from '../../lib/supabase';
import { getPendingAction, consumePendingAction, wasRecentlyConsumed, purgeExpiredPendingActions } from './pendingActionStore';
import { PATIENT_REGISTRATION_ROLES } from './toolExecutor';
import { findDuplicatePatients } from './tools/registerPatient';
import { getPatientCardButtons } from './nlu/responseFormatter';
import { purgeExpired } from './toolCache';
import { purgeExpiredDialogueStates } from './nlu/dialogueState';
import { checkRateLimit } from './rateLimiter';
import { handleChatRequest } from './nlu/agent';
import { getMainButtons } from './nlu/responseFormatter';

const router = Router();

// Periodic cleanup of expired cache entries, pending actions, and dialogue states (every 5 mins)
setInterval(() => {
  purgeExpired();
  purgeExpiredPendingActions();
  purgeExpiredDialogueStates();
}, 5 * 60 * 1000).unref();

// ─── POST /api/chat ──────────────────────────────────────────────────────────

router.post('/', async (req: ChatRequest, res: Response): Promise<void> => {
  if (process.env.AI_CHAT_ENABLED === 'false') {
    res.status(503).json({
      error: 'The AI Assistant is currently disabled. Please contact your administrator.',
    });
    return;
  }

  const chatUser = req.chatUser!;
  const body = (req.body || {}) as {
    text?: unknown;
    action?: Record<string, unknown>;
  };

  const hasAction = Boolean(body.action && typeof body.action === 'object' && !Array.isArray(body.action));
  const hasText = typeof body.text === 'string' && body.text.trim().length > 0;

  if (!hasAction && !hasText) {
    res.status(400).json({ error: 'Request body must contain either text or action.' });
    return;
  }

  // Rate limit: 20/min for typed text, 60/min for button actions
  const rateKind = hasAction ? 'action' : 'text';
  const rateLimit = checkRateLimit(chatUser.id, rateKind);
  if (!rateLimit.allowed) {
    res.status(429).json({
      error: `Rate limit exceeded (${rateLimit.limit}/min). Please try again in ${rateLimit.retryAfterSec} seconds.`,
      retryAfterSec: rateLimit.retryAfterSec,
    });
    return;
  }

  try {
    const output = await handleChatRequest(
      hasAction
        ? { action: body.action }
        : { text: String(body.text).trim().slice(0, 1000) },
      chatUser
    );

    res.json({
      reply: output.reply,
      buttons: output.buttons,
      pendingAction: output.pendingAction
        ? output.pendingAction.type === 'register_patient'
          ? {
              type: 'register_patient',
              actionId: output.pendingAction.id,
              patientName: output.pendingAction.patientName,
              firstName: output.pendingAction.firstName,
              lastName: output.pendingAction.lastName,
              dob: output.pendingAction.dob,
              gender: output.pendingAction.gender,
              phoneLast4: output.pendingAction.phone ? output.pendingAction.phone.slice(-4) : undefined,
            }
          : {
              type: 'book_appointment',
              actionId: output.pendingAction.id,
              patientName: output.pendingAction.patientName,
              doctorName: output.pendingAction.doctorName,
              department: output.pendingAction.department,
              date: output.pendingAction.date,
              time: output.pendingAction.time,
            }
        : undefined,
    });
  } catch (err: any) {
    console.error(`[chat] Unexpected error for user ${chatUser.username}:`, err);
    res.status(500).json({
      reply: `Sorry, an error occurred: ${err.message || 'Please try again later.'}`,
      buttons: getMainButtons(chatUser.role),
    });
  }
});

// ─── POST /api/chat/confirm-action ──────────────────────────────────────────

router.post('/confirm-action', async (req: ChatRequest, res: Response): Promise<void> => {
  const chatUser = req.chatUser!;
  const { actionId } = req.body as { actionId?: string };

  if (!actionId || typeof actionId !== 'string') {
    res.status(400).json({ error: 'actionId is required.' });
    return;
  }

  // 1. Peek action in pendingActionStore for ownership & role checks
  const peeked = getPendingAction(actionId);
  if (!peeked) {
    if (wasRecentlyConsumed(actionId)) {
      res.status(409).json({
        error: 'This appointment confirmation has already been processed.',
      });
      return;
    }
    res.status(400).json({
      error: 'Appointment confirmation request has expired or is invalid. Please request a new appointment.',
    });
    return;
  }

  // 2. Ownership check: Must match the authenticated user
  if (peeked.userId !== chatUser.id) {
    res.status(403).json({
      error: 'You do not have permission to confirm this appointment.',
    });
    return;
  }

  // 3. Role check
  const canonicalRole = normalizeRole(chatUser.role);
  if (peeked.type === 'register_patient') {
    if (!PATIENT_REGISTRATION_ROLES.has(canonicalRole)) {
      res.status(403).json({
        error: `Role '${canonicalRole}' is not authorized to register patients.`,
      });
      return;
    }

    const action = consumePendingAction(actionId);
    if (!action) {
      res.status(409).json({
        error: 'This registration confirmation has already been processed.',
      });
      return;
    }

    if (!action.overrideDuplicate) {
      const dups = await findDuplicatePatients({
        firstName: action.firstName || '',
        lastName: action.lastName || '',
        dob: action.dob || '',
        phone: action.phone || '',
      });
      if (dups.length > 0) {
        res.status(409).json({
          error: `A matching patient record (${dups[0].name}) already exists. Please use the existing patient or confirm duplicate override.`,
        });
        return;
      }
    }

    const newPatientPayload = {
      id: String(Date.now()),
      first_name: action.firstName || '',
      last_name: action.lastName || '',
      dob: action.dob || '',
      gender: action.gender || 'Male',
      phone: action.phone || '',
      email: '',
      address: '',
      registration_date: new Date().toISOString(),
      photo_url: null,
    };

    const { data: newPatient, error: regError } = await supabaseAdmin
      .from('patients')
      .insert(newPatientPayload)
      .select('*')
      .single();

    if (regError) {
      console.error('[confirmAction] Database error creating patient:', regError.message);
      res.status(500).json({
        error: `Failed to register patient in database: ${regError.message}`,
      });
      return;
    }

    try {
      await supabaseAdmin.from('ai_chat_audit').insert({
        user_id: chatUser.id,
        role: canonicalRole,
        user_message: `Confirmed patient registration [REDACTED]`,
        tool_name: 'confirm_register_patient',
        tool_args: {
          actionId,
          patientId: newPatient?.id,
          gender: action.gender,
          overrideDuplicate: Boolean(action.overrideDuplicate),
          _path: 'button',
          _intent: 'REGISTER_PATIENT',
        },
        patient_id: null,
        status: 'ok',
      });
    } catch (auditErr: any) {
      console.warn('[confirmAction] Audit log write warning:', auditErr.message);
    }

    res.json({
      success: true,
      message: `Patient **${action.patientName}** registered successfully (ID: ${newPatient?.id}).`,
      patientId: newPatient?.id,
      patient: newPatient,
      buttons: getPatientCardButtons(String(newPatient?.id || ''), canonicalRole),
    });
    return;
  }

  const canBook = ['administrator', 'doctor', 'nurse', 'receptionist'].includes(canonicalRole);
  if (!canBook) {
    res.status(403).json({
      error: `Role '${canonicalRole}' is not authorized to finalize appointment bookings.`,
    });
    return;
  }

  // 3b. Atomically consume the pending action BEFORE any async DB work (prevents concurrent double-confirm)
  const action = consumePendingAction(actionId);
  if (!action) {
    res.status(409).json({
      error: 'This appointment confirmation has already been processed.',
    });
    return;
  }

  // 4. Live entity & past-slot checks: verify date/time is not past, patient exists, and doctor is still active
  const todayIST = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const currentISTTime = new Date().toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  if (action.date < todayIST || (action.date === todayIST && action.time <= currentISTTime)) {
    res.status(409).json({
      error: `Cannot confirm a past time slot (${action.time} on ${action.date}). Please choose an upcoming slot.`,
    });
    return;
  }

  const { data: livePatient } = await supabaseAdmin
    .from('patients')
    .select('id')
    .eq('id', action.patientId)
    .maybeSingle();

  if (!livePatient) {
    res.status(409).json({
      error: 'Patient record is no longer available. Please start a new booking.',
    });
    return;
  }

  const { data: liveDoctor } = await supabaseAdmin
    .from('employees')
    .select('id, status')
    .eq('id', action.doctorId)
    .maybeSingle();

  if (!liveDoctor || (liveDoctor.status || '').toLowerCase() !== 'active') {
    res.status(409).json({
      error: `${action.doctorName} is no longer active. Please select another doctor.`,
    });
    return;
  }

  // 4b. Double-booking guard: Re-check that doctor slot & patient time are still free
  const { data: existingBooking } = await supabaseAdmin
    .from('appointments')
    .select('id')
    .eq('doctor_id', action.doctorId)
    .eq('date', action.date)
    .eq('time', action.time)
    .neq('status', 'Cancelled')
    .maybeSingle();

  if (existingBooking) {
    res.status(409).json({
      error: `The slot ${action.time} on ${action.date} was just booked by another staff member. Please select another time.`,
    });
    return;
  }

  const { data: patientConflict } = await supabaseAdmin
    .from('appointments')
    .select('id')
    .eq('patient_id', action.patientId)
    .eq('date', action.date)
    .eq('time', action.time)
    .neq('status', 'Cancelled')
    .maybeSingle();

  if (patientConflict) {
    res.status(409).json({
      error: `${action.patientName} already has an appointment booked on ${action.date} at ${action.time}.`,
    });
    return;
  }

  // 5. Insert confirmed appointment into database (matching UI booking row structure)
  const { data: newApt, error: insertError } = await supabaseAdmin
    .from('appointments')
    .insert({
      id: String(Date.now()),
      patient_id: action.patientId,
      doctor_id: action.doctorId,
      department_id: action.departmentId || null,
      date: action.date,
      time: action.time,
      status: 'Scheduled',
      visit_type: 'New Visit',
      payment_mode: 'CASH',
      symptoms: null,
      notes: '',
    })
    .select('*')
    .single();

  if (insertError) {
    if (insertError.code === '23505') {
      res.status(409).json({
        error: `The slot ${action.time} on ${action.date} was just booked by another staff member. Please select another time.`,
      });
      return;
    }
    console.error('[confirmAction] Database error creating appointment:', insertError.message);
    res.status(500).json({
      error: `Failed to record appointment in database: ${insertError.message}`,
    });
    return;
  }

  // 6. Write audit log entry
  const isUuidPatient = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(action.patientId);
  try {
    await supabaseAdmin.from('ai_chat_audit').insert({
      user_id: chatUser.id,
      role: canonicalRole,
      user_message: `Confirmed booking [REDACTED] on ${action.date} at ${action.time}`,
      tool_name: 'confirm_appointment',
      tool_args: {
        actionId,
        patientId: action.patientId,
        doctorId: action.doctorId,
        date: action.date,
        time: action.time,
        appointmentId: newApt?.id,
        _path: 'button',
        _intent: 'CONFIRM_APPOINTMENT',
      },
      patient_id: isUuidPatient ? action.patientId : null,
      status: 'ok',
    });
  } catch (auditErr: any) {
    console.warn('[confirmAction] Audit log write warning:', auditErr.message);
  }

  res.json({
    success: true,
    message: `Appointment successfully booked for ${action.patientName} with ${action.doctorName} on ${action.date} at ${action.time}.`,
    appointmentId: newApt?.id,
    appointment: newApt,
  });
});

export default router;
