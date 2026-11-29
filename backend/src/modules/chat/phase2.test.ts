/**
 * phase2.test.ts
 *
 * Phase 2 Booking State Machine & /confirm-action Verification Suite.
 * Run with: npx ts-node src/modules/chat/phase2.test.ts
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

import express from 'express';
import http from 'node:http';
import { handleChatRequest } from './nlu/agent';
import { clearDialogueState, getDialogueState, upsertDialogueState } from './nlu/dialogueState';
import { savePendingAction, deletePendingAction } from './pendingActionStore';
import { supabaseAdmin } from '../../lib/supabase';
import chatController from './chat.controller';
import { ChatRequest } from './resolveChatUser';

function makeApp(mockUser: { id: string; username: string; role: string; fullName: string }) {
  const app = express();
  app.use(express.json());
  app.use((req: ChatRequest, _res, next) => {
    req.chatUser = mockUser;
    next();
  });
  app.use('/api/chat', chatController);
  return app;
}

async function postConfirm(
  user: { id: string; username: string; role: string; fullName: string },
  actionId: string
): Promise<{ status: number; body: any }> {
  const app = makeApp(user);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address() as any;
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/chat/confirm-action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionId }),
    });
    const body = await res.json();
    return { status: res.status, body };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function runTests() {
  console.log('=== PHASE 2 BOOKING TEST TRANSCRIPT ===\n');

  const { data: adminRow } = await supabaseAdmin
    .from('app_users')
    .select('id, username, role, full_name')
    .eq('username', 'admin')
    .single();
  assert.ok(adminRow, 'admin user must exist');

  const adminUser = {
    id: adminRow.id,
    username: adminRow.username,
    role: 'administrator',
    fullName: adminRow.full_name || 'Admin',
  };
  const labUser = {
    id: 'test-lab-id',
    username: 'lab1',
    role: 'lab',
    fullName: 'Lab User',
  };

  // Find a doctor with doctor_availability and a real patient
  const { data: availRows } = await supabaseAdmin
    .from('doctor_availability')
    .select('doctor_id, day_of_week, start_time, end_time')
    .limit(5);
  assert.ok(availRows && availRows.length > 0, 'Need at least 1 doctor_availability row in DB');

  const availDocId = availRows[0].doctor_id;
  const availDayRaw = availRows[0].day_of_week;

  // Compute next future date matching availDayRaw (integer 0..6 or weekday name) in Asia/Kolkata
  const todayIso = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const [ty, tm, td] = todayIso.split('-').map(Number);
  let targetDateIso = todayIso;
  for (let offset = 1; offset <= 7; offset++) {
    const dt = new Date(Date.UTC(ty, tm - 1, td + offset, 12, 0, 0));
    const wdIndex = dt.getUTCDay();
    const wdName = dt.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'Asia/Kolkata' });
    if (
      Number(availDayRaw) === wdIndex ||
      String(availDayRaw).toLowerCase() === wdName.toLowerCase()
    ) {
      targetDateIso = dt.toISOString().slice(0, 10);
      break;
    }
  }

  const { data: docInfo } = await supabaseAdmin
    .from('employees')
    .select('id, first_name, last_name')
    .eq('id', availDocId)
    .single();
  assert.ok(docInfo, 'Doctor from availability must exist');
  const docLastName = docInfo.last_name || docInfo.first_name;

  const { data: samplePatients } = await supabaseAdmin
    .from('patients')
    .select('id, first_name, last_name')
    .limit(2);
  assert.ok(samplePatients && samplePatients.length > 0, 'Need at least 1 patient');
  const patient = samplePatients[0];
  const patientName = `${patient.first_name || ''} ${patient.last_name || ''}`.trim();

  // ── 1. Ambiguous doctor + typed booking NEVER auto-fills lastPatientId ─────
  clearDialogueState(adminUser.id);
  upsertDialogueState(adminUser.id, {
    expecting: null,
    lastPatientId: patient.id,
    lastPatientName: patientName,
  });

  const step1 = await handleChatRequest({ text: 'book appointment for today for doctor sm' }, adminUser);
  assert.ok(
    step1.buttons?.some((b) => b.action?.type === 'SELECT_DOCTOR'),
    'Ambiguous doctor should present SELECT_DOCTOR buttons'
  );
  console.log('[PASS] 1. Ambiguous doctor buttons:', step1.buttons?.map((b) => b.label));

  const docPick = step1.buttons!.find((b) => b.action?.type === 'SELECT_DOCTOR')!;
  const step2 = await handleChatRequest({ action: docPick.action }, adminUser);
  assert.match(
    step2.reply,
    /Which patient is this appointment for/i,
    'Typed booking MUST ask for patient even when lastPatientId is set'
  );
  console.log('[PASS] 2. Typed booking did NOT auto-fill patient:', step2.reply);

  // ── 2. Cancel mid-flow clears booking state ────────────────────────────────
  const cancelRes = await handleChatRequest({ text: 'cancel' }, adminUser);
  assert.match(cancelRes.reply, /Cancelled/i);
  assert.equal(getDialogueState(adminUser.id)?.booking, undefined, 'Booking draft must be cleared on cancel');
  console.log('[PASS] 3. Cancel mid-flow cleared booking state:', cancelRes.reply);

  // ── 3. Mixed typing & clicking + mid-flow change + slot choice ─────────────
  clearDialogueState(adminUser.id);
  // Start from Patient Card [Book appointment] button
  const cardStart = await handleChatRequest(
    { action: { type: 'START_BOOKING', patientId: patient.id } },
    adminUser
  );
  assert.match(cardStart.reply, /Which doctor/i);
  console.log('[PASS] 4a. Patient Card [Book appointment] preset patient:', cardStart.reply);

  // Type doctor name (with explicit doctor ID via search or name)
  const typeDoc = await handleChatRequest({ text: `${docInfo.first_name} ${docLastName}`.trim() }, adminUser);
  // Handle either single match -> asks date, or multiple -> pick matching doctorId
  let afterDoc = typeDoc;
  if (typeDoc.buttons?.some((b) => b.action?.type === 'SELECT_DOCTOR')) {
    const exactBtn = typeDoc.buttons.find((b) => b.action?.doctorId === availDocId) || typeDoc.buttons[0];
    afterDoc = await handleChatRequest({ action: exactBtn.action }, adminUser);
  }
  assert.match(afterDoc.reply, /Which date/i);
  console.log('[PASS] 4b. Doctor selected -> asks date:', afterDoc.reply);

  // Pick a date via button, then test mid-flow "change date", then provide targetDateIso
  const pickWrongDate = await handleChatRequest(
    { action: { type: 'SELECT_DATE', date: targetDateIso } },
    adminUser
  );
  assert.ok(
    pickWrongDate.buttons?.some((b) => b.action?.type === 'SELECT_SLOT') ||
      /No free slots/i.test(pickWrongDate.reply)
  );
  const changeDate = await handleChatRequest({ text: 'change date' }, adminUser);
  assert.match(changeDate.reply, /which date would you like/i);
  console.log('[PASS] 4c. Mid-flow "change date":', changeDate.reply);

  const pickDateAgain = await handleChatRequest(
    { action: { type: 'SELECT_DATE', date: targetDateIso } },
    adminUser
  );
  const slotBtns = pickDateAgain.buttons?.filter((b) => b.action?.type === 'SELECT_SLOT') || [];
  assert.ok(slotBtns.length > 0, `Expected open slots on ${targetDateIso}`);
  console.log('[PASS] 4d. Slots shown as buttons:', slotBtns.map((b) => b.label).slice(0, 4));

  // Forged slot not in availableSlots must be rejected
  const forgedSlot = await handleChatRequest(
    { action: { type: 'SELECT_SLOT', time: '23:55' } },
    adminUser
  );
  assert.match(forgedSlot.reply, /option expired/i);
  console.log('[PASS] 4e. Forged SELECT_SLOT rejected:', forgedSlot.reply);

  // Choose first open slot by typing its time (e.g. "09:00" or "9:00 AM")
  const chosenSlotTime = String(slotBtns[0].action.time);
  const prepRes = await handleChatRequest({ text: chosenSlotTime }, adminUser);
  assert.ok(prepRes.pendingAction, 'Typing valid slot time must produce pendingAction ConfirmationCard');
  console.log('[PASS] 4f. Typed slot time -> pendingAction created:', {
    id: prepRes.pendingAction.id,
    patient: prepRes.pendingAction.patientName,
    doctor: prepRes.pendingAction.doctorName,
    date: prepRes.pendingAction.date,
    time: prepRes.pendingAction.time,
  });

  // ── 4. No slots scenario ───────────────────────────────────────────────────
  // Find a day of week where availDocId is NOT scheduled
  const { data: docAllAvail } = await supabaseAdmin
    .from('doctor_availability')
    .select('day_of_week')
    .eq('doctor_id', availDocId);
  const scheduledDays = new Set((docAllAvail || []).map((a: any) => String(a.day_of_week).toLowerCase()));
  let closedDateIso: string | null = null;
  for (let offset = 1; offset <= 7; offset++) {
    const dt = new Date(Date.UTC(ty, tm - 1, td + offset, 12, 0, 0));
    const wdIdx = String(dt.getUTCDay());
    const wd = dt.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'Asia/Kolkata' });
    if (!scheduledDays.has(wdIdx) && !scheduledDays.has(wd.toLowerCase())) {
      closedDateIso = dt.toISOString().slice(0, 10);
      break;
    }
  }
  if (closedDateIso) {
    clearDialogueState(adminUser.id);
    upsertDialogueState(adminUser.id, {
      expecting: 'date',
      booking: {
        doctorId: availDocId,
        doctorName: `Dr. ${docInfo.first_name} ${docLastName}`.trim(),
        patientId: patient.id,
        patientName,
      },
    });
    const noSlotsRes = await handleChatRequest({ action: { type: 'SELECT_DATE', date: closedDateIso } }, adminUser);
    assert.match(noSlotsRes.reply, /No free slots/i);
    console.log('[PASS] 5. No slots scenario:', noSlotsRes.reply);
  } else {
    console.log('[INFO] 5. Doctor is scheduled all 7 days; skipping closed-day check');
  }

  // ── 5. Slot taken before /confirm-action (409 Conflict) ────────────────────
  {
    const tempApt = await supabaseAdmin
      .from('appointments')
      .insert({
        id: `test_apt_${Date.now()}`,
        patient_id: patient.id,
        doctor_id: availDocId,
        date: targetDateIso,
        time: chosenSlotTime,
        status: 'Scheduled',
        visit_type: 'New Visit',
        notes: 'Phase 2 concurrency test record',
      })
      .select('id')
      .single();
    try {
      const conflictRes = await postConfirm(adminUser, prepRes.pendingAction!.id);
      assert.equal(conflictRes.status, 409, 'Slot taken before confirm must return 409');
      console.log('[PASS] 6. Slot taken before confirm rejected (409):', conflictRes.body);
    } finally {
      if (tempApt.data?.id) {
        await supabaseAdmin.from('appointments').delete().eq('id', tempApt.data.id);
      }
    }
  }

  // ── 6. Expired pending action (400) ────────────────────────────────────────
  {
    const expiredAction = savePendingAction({
      userId: adminUser.id,
      patientId: patient.id,
      patientName,
      doctorId: availDocId,
      doctorName: `Dr. ${docInfo.first_name} ${docLastName}`.trim(),
      date: targetDateIso,
      time: chosenSlotTime,
    });
    expiredAction.expiresAt = Date.now() - 1000; // force expired
    const expRes = await postConfirm(adminUser, expiredAction.id);
    assert.equal(expRes.status, 400);
    assert.match(expRes.body.error, /expired/i);
    console.log('[PASS] 7. Expired pending action rejected (400):', expRes.body);
  }

  // ── 7. Lab user blocked from booking & /confirm-action (403) ───────────────
  {
    const labTyped = await handleChatRequest({ text: 'book appointment for today for doctor sm' }, labUser);
    assert.match(labTyped.reply, /Access denied/i);

    const someAction = savePendingAction({
      userId: labUser.id,
      patientId: patient.id,
      patientName,
      doctorId: availDocId,
      doctorName: `Dr. ${docInfo.first_name} ${docLastName}`.trim(),
      date: targetDateIso,
      time: chosenSlotTime,
    });
    try {
      const labConfirm = await postConfirm(labUser, someAction.id);
      assert.equal(labConfirm.status, 403);
      console.log('[PASS] 8. Lab user blocked in both chat and /confirm-action (403):', labConfirm.body);
    } finally {
      deletePendingAction(someAction.id);
    }
  }

  console.log('\n=== ALL PHASE 2 BOOKING TESTS PASSED ===');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('PHASE 2 TEST FAILED:', err);
  process.exit(1);
});
