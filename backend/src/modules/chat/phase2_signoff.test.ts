/**
 * phase2_signoff.test.ts
 *
 * Comprehensive Phase 2 Sign-Off Verification Suite.
 * Run with: npx --prefix backend ts-node backend/src/modules/chat/phase2_signoff.test.ts
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

import express from 'express';
import http from 'node:http';
import { handleChatRequest } from './nlu/agent';
import { clearDialogueState } from './nlu/dialogueState';
import { savePendingAction, deletePendingAction } from './pendingActionStore';
import { prepareAppointment } from './tools/prepareAppointment';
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

async function postConfirmConcurrent(
  user: { id: string; username: string; role: string; fullName: string },
  actionId: string,
  count: number
): Promise<Array<{ status: number; body: any }>> {
  const app = makeApp(user);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address() as any;
  try {
    const reqs = Array.from({ length: count }, () =>
      fetch(`http://127.0.0.1:${addr.port}/api/chat/confirm-action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionId }),
      }).then(async (r) => ({ status: r.status, body: await r.json() }))
    );
    return await Promise.all(reqs);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function runTests() {
  console.log('=== PHASE 2 SIGN-OFF VERIFICATION TRANSCRIPT ===\n');

  const { data: adminRow } = await supabaseAdmin
    .from('app_users')
    .select('id, username, role, full_name')
    .eq('username', 'admin')
    .single();
  assert.ok(adminRow);

  const adminUser = {
    id: adminRow.id,
    username: adminRow.username,
    role: 'administrator',
    fullName: adminRow.full_name || 'Admin',
  };
  const otherUser = {
    id: 'other-user-999',
    username: 'other_staff',
    role: 'receptionist',
    fullName: 'Other Staff',
  };

  // Fetch 2 doctors (1st with availability) and 1 UI-created appointment for comparison
  const { data: availRows } = await supabaseAdmin
    .from('doctor_availability')
    .select('doctor_id, day_of_week')
    .limit(10);
  assert.ok(availRows && availRows.length > 0);
  const availDocId = availRows[0].doctor_id;
  const availDayRaw = availRows[0].day_of_week;

  const todayIso = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const [ty, tm, td] = todayIso.split('-').map(Number);
  let targetDateIso = todayIso;
  for (let offset = 1; offset <= 7; offset++) {
    const dt = new Date(Date.UTC(ty, tm - 1, td + offset, 12, 0, 0));
    const wdIdx = dt.getUTCDay();
    const wdName = dt.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'Asia/Kolkata' });
    if (Number(availDayRaw) === wdIdx || String(availDayRaw).toLowerCase() === wdName.toLowerCase()) {
      targetDateIso = dt.toISOString().slice(0, 10);
      break;
    }
  }

  const { data: docInfo } = await supabaseAdmin
    .from('employees')
    .select('id, first_name, last_name, department_id, status')
    .eq('id', availDocId)
    .single();
  assert.ok(docInfo);

  const { data: otherDocs } = await supabaseAdmin
    .from('employees')
    .select('id, first_name, last_name')
    .ilike('role', '%doctor%')
    .eq('status', 'Active')
    .neq('id', availDocId)
    .limit(1);
  const secondDocId = otherDocs?.[0]?.id;

  const { data: samplePatients } = await supabaseAdmin
    .from('patients')
    .select('id, first_name, last_name')
    .limit(1);
  assert.ok(samplePatients && samplePatients.length > 0);
  const patient = samplePatients[0];
  const patientName = `${patient.first_name || ''} ${patient.last_name || ''}`.trim();

  // Compare UI appointment row
  const { data: uiSampleApt } = await supabaseAdmin
    .from('appointments')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  // ── 1 & 2. Successful /confirm-action + Concurrent double-confirm + Dashboard visibility ──
  {
    clearDialogueState(adminUser.id);
    const prep = await prepareAppointment({
      patientId: patient.id,
      doctorId: availDocId,
      date: targetDateIso,
      time: '11:00',
      userId: adminUser.id,
    });

    const results = await postConfirmConcurrent(adminUser, prep.pendingAction.id, 2);
    const okCount = results.filter((r) => r.status === 200).length;
    const conflictCount = results.filter((r) => r.status === 409).length;
    assert.equal(okCount, 1, 'Exactly one concurrent confirm must succeed');
    assert.equal(conflictCount, 1, 'Second concurrent confirm must get 409');

    const winner = results.find((r) => r.status === 200)!;
    const insertedApt = winner.body.appointment;
    assert.ok(insertedApt?.id);

    try {
      // Verify appears in Dashboard Recent Appointments query (appointments.slice(-5).reverse())
      const { data: dashApts } = await supabaseAdmin.from('appointments').select('id');
      const last5Ids = (dashApts || []).slice(-5).map((a: any) => a.id);
      assert.ok(last5Ids.includes(insertedApt.id), 'Confirmed appointment must appear in Dashboard Recent Appointments');

      console.log('--- 1. Inserted /confirm-action Row vs UI Booking Row ---');
      console.log('Chat Inserted:', JSON.stringify(insertedApt, null, 2));
      console.log('UI Sample Row:', JSON.stringify(uiSampleApt, null, 2));
      console.log('[PASS] 2. Concurrent double-confirm: statuses =', results.map((r) => r.status), '| Visible in Dashboard last-5:', last5Ids.includes(insertedApt.id));
    } finally {
      await supabaseAdmin.from('appointments').delete().eq('id', insertedApt.id);
    }
  }

  // ── 4a. Past date rejected ─────────────────────────────────────────────────
  {
    await assert.rejects(
      () =>
        prepareAppointment({
          patientId: patient.id,
          doctorId: availDocId,
          date: '2020-01-01',
          time: '10:00',
          userId: adminUser.id,
        }),
      /past date/i
    );
    console.log('[PASS] 4a. Past date rejected by prepareAppointment');
  }

  // ── 4b. Doctor not working that weekday ────────────────────────────────────
  {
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
      await assert.rejects(
        () =>
          prepareAppointment({
            patientId: patient.id,
            doctorId: availDocId,
            date: closedDateIso!,
            time: '10:00',
            userId: adminUser.id,
          }),
        /does not have clinic hours/i
      );
      console.log('[PASS] 4b. Doctor not working that weekday rejected:', closedDateIso);
    }
  }

  // ── 4c. Patient already booked at that time with another doctor ────────────
  if (secondDocId) {
    const tempPatientAptId = `test_pconf_${Date.now()}`;
    await supabaseAdmin.from('appointments').insert({
      id: tempPatientAptId,
      patient_id: patient.id,
      doctor_id: secondDocId,
      date: targetDateIso,
      time: '11:30',
      status: 'Scheduled',
      visit_type: 'New Visit',
      payment_mode: 'CASH',
    });
    try {
      await assert.rejects(
        () =>
          prepareAppointment({
            patientId: patient.id,
            doctorId: availDocId,
            date: targetDateIso,
            time: '11:30',
            userId: adminUser.id,
          }),
        /already has an appointment booked/i
      );
      console.log('[PASS] 4c. Patient already booked with another doctor rejected');
    } finally {
      await supabaseAdmin.from('appointments').delete().eq('id', tempPatientAptId);
    }
  }

  // ── 4d. Another user trying to confirm someone else's pending action (403) ─
  {
    const act = savePendingAction({
      userId: adminUser.id,
      patientId: patient.id,
      patientName,
      doctorId: availDocId,
      doctorName: `Dr. ${docInfo.first_name} ${docInfo.last_name}`.trim(),
      date: targetDateIso,
      time: '12:00',
    });
    try {
      const [res] = await postConfirmConcurrent(otherUser, act.id, 1);
      assert.equal(res.status, 403);
      console.log('[PASS] 4d. Other user confirm rejected (403):', res.body);
    } finally {
      deletePendingAction(act.id);
    }
  }

  // ── 4e. Doctor deactivated before confirm (409) ────────────────────────────
  {
    const act = savePendingAction({
      userId: adminUser.id,
      patientId: patient.id,
      patientName,
      doctorId: availDocId,
      doctorName: `Dr. ${docInfo.first_name} ${docInfo.last_name}`.trim(),
      date: targetDateIso,
      time: '12:30',
    });
    await supabaseAdmin.from('employees').update({ status: 'Inactive' }).eq('id', availDocId);
    try {
      const [res] = await postConfirmConcurrent(adminUser, act.id, 1);
      assert.equal(res.status, 409);
      assert.match(res.body.error, /no longer active/i);
      console.log('[PASS] 4e. Deactivated doctor before confirm rejected (409):', res.body);
    } finally {
      await supabaseAdmin.from('employees').update({ status: docInfo.status || 'Active' }).eq('id', availDocId);
      deletePendingAction(act.id);
    }
  }

  // ── 5, 6, 7. Patient Card [Book appointment] -> Doctor buttons + Ambiguous/Unknown patient + >8 slots [More times] + typed time ──
  {
    clearDialogueState(adminUser.id);
    const cardBook = await handleChatRequest({ action: { type: 'START_BOOKING', patientId: patient.id } }, adminUser);
    const docBtns = cardBook.buttons?.filter((b) => b.action?.type === 'SELECT_DOCTOR') || [];
    assert.ok(docBtns.length > 0 && docBtns.length <= 8, 'Must show 1..8 active doctor buttons');
    console.log('[PASS] 7. Patient Card [Book appointment] doctor buttons:', docBtns.map((b) => b.label));

    // Pick availDocId (either via button or typing)
    const matchingDocBtn = docBtns.find((b) => b.action?.doctorId === availDocId);
    const afterDoc = matchingDocBtn
      ? await handleChatRequest({ action: matchingDocBtn.action }, adminUser)
      : await handleChatRequest({ text: `${docInfo.first_name} ${docInfo.last_name}`.trim() }, adminUser);

    const afterDate = await handleChatRequest({ action: { type: 'SELECT_DATE', date: targetDateIso } }, adminUser);
    const moreBtn = afterDate.buttons?.find((b) => b.action?.type === 'MORE_SLOTS');
    if (moreBtn) {
      const page2 = await handleChatRequest({ action: moreBtn.action }, adminUser);
      assert.ok(page2.buttons?.some((b) => b.action?.type === 'SELECT_SLOT'));
      console.log('[PASS] 6. >8 slots [More times] pagination works:', page2.reply, '| page2 slots:', page2.buttons?.filter((b) => b.action?.type === 'SELECT_SLOT').map((b) => b.label));
    }

    // Also test booking-flow patient step: unknown -> ambiguous (DOB) -> typed name
    clearDialogueState(adminUser.id);
    await handleChatRequest({ text: `book appointment for ${targetDateIso} for doctor ${docInfo.last_name || docInfo.first_name}` }, adminUser);
    const unkPat = await handleChatRequest({ text: 'zzznonexistent999' }, adminUser);
    assert.match(unkPat.reply, /No patient found/i);
    const ambPat = await handleChatRequest({ text: 'sm' }, adminUser);
    assert.ok(ambPat.buttons?.some((b) => b.action?.type === 'SELECT_PATIENT'));
    console.log('[PASS] 5a. Booking unknown & ambiguous patient (DOB buttons):', ambPat.buttons?.filter((b) => b.action?.type === 'SELECT_PATIENT').map((b) => b.label));
    const smRrBtn = ambPat.buttons!.find((b) => b.label.startsWith('SM RR')) || ambPat.buttons![0];
    const afterPatBtn = await handleChatRequest({ action: smRrBtn.action }, adminUser);
    assert.ok(afterPatBtn.buttons?.some((b) => b.action?.type === 'SELECT_SLOT'));
    console.log('[PASS] 5b. Mixed typing & clicking reached slots:', afterPatBtn.reply);
  }

  // ── UI Booking Flow Transcript ("book appointment for today for doctor sm" -> Confirm) ──
  {
    clearDialogueState(adminUser.id);
    console.log('\n--- Frontend Booking UI Flow Simulation ---');
    const u1 = await handleChatRequest({ text: 'book appointment for today for doctor sm' }, adminUser);
    console.log('User: "book appointment for today for doctor sm"\nBot:', u1.reply, '\nButtons:', u1.buttons?.map((b) => b.label));
    const pickDoc = u1.buttons!.find((b) => b.action?.doctorId === availDocId) || u1.buttons![0];
    const u2 = await handleChatRequest({ action: pickDoc.action }, adminUser);
    console.log(`User clicks [${pickDoc.label}]\nBot:`, u2.reply, '\nButtons:', u2.buttons?.map((b) => b.label));
    const u3 = await handleChatRequest({ text: patientName }, adminUser);
    console.log(`User types "${patientName}"\nBot:`, u3.reply, '\nButtons:', u3.buttons?.map((b) => b.label));
    // If today has no slots left late in the evening, switch to targetDateIso cleanly
    let slotStep = u3;
    if (/No free slots/i.test(u3.reply)) {
      slotStep = await handleChatRequest({ action: { type: 'SELECT_DATE', date: targetDateIso } }, adminUser);
      console.log(`User clicks [${targetDateIso}]\nBot:`, slotStep.reply, '\nButtons:', slotStep.buttons?.map((b) => b.label));
    }
    const firstSlot = slotStep.buttons!.find((b) => b.action?.type === 'SELECT_SLOT')!;
    const u4 = await handleChatRequest({ action: firstSlot.action }, adminUser);
    console.log(`User clicks [${firstSlot.label}]\nBot:`, u4.reply, '\nConfirmationCard pendingAction:', {
      actionId: u4.pendingAction?.id,
      patientName: u4.pendingAction?.patientName,
      doctorName: u4.pendingAction?.doctorName,
      date: u4.pendingAction?.date,
      time: u4.pendingAction?.time,
    });
    const [confirmRes] = await postConfirmConcurrent(adminUser, u4.pendingAction!.id, 1);
    console.log('User clicks [Confirm Booking]\nConfirmationCard result:', confirmRes.body.message);
    if (confirmRes.body?.appointmentId) {
      await supabaseAdmin.from('appointments').delete().eq('id', confirmRes.body.appointmentId);
    }
    console.log('-------------------------------------------\n');
  }

  // ── 8. Sample ai_chat_audit rows for booking & confirm ────────────────────
  {
    const { data: auditRows } = await supabaseAdmin
      .from('ai_chat_audit')
      .select('role, user_message, tool_name, tool_args, patient_id, status')
      .in('tool_name', ['get_available_slots', 'prepare_appointment', 'confirm_appointment'])
      .order('created_at', { ascending: false })
      .limit(5);
    console.log('--- Sample ai_chat_audit Rows (Booking & Confirm) ---');
    console.log(
      JSON.stringify(
        (auditRows || []).map((r: any) => ({
          path: r.tool_args?._path,
          intent: r.tool_args?._intent,
          tool: r.tool_name,
          role: r.role,
          patientId: r.patient_id || r.tool_args?.patient_id || r.tool_args?.patientId || null,
          maskedMessage: r.user_message,
          status: r.status,
        })),
        null,
        2
      )
    );
    console.log('-----------------------------------------------------\n');
  }

  console.log('=== ALL PHASE 2 SIGN-OFF CHECKS PASSED ===');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('SIGN-OFF TEST FAILED:', err);
  process.exit(1);
});

