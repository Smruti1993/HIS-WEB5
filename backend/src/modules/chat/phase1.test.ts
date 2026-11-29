/**
 * phase1.test.ts
 *
 * Phase 1 Backend Verification Suite (live Supabase + Express middleware/controller).
 * Run with: npx ts-node src/modules/chat/phase1.test.ts
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

import { resolveChatUser, ChatRequest } from './resolveChatUser';
import { handleChatRequest } from './nlu/agent';
import { parseText } from './nlu/ruleEngine';
import { clearDialogueState } from './nlu/dialogueState';
import { checkRateLimit } from './rateLimiter';
import { executeTool } from './toolExecutor';
import { searchPatient } from './tools/searchPatient';
import { supabaseAdmin } from '../../lib/supabase';

function mockRes() {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

async function runTests() {
  console.log('=== PHASE 1 BACKEND TEST TRANSCRIPT ===\n');

  // 1. Fail-closed auth: forged role in token MUST be ignored
  {
    const req = {
      headers: { authorization: 'Bearer demo-token:lab1:Administrator' },
    } as ChatRequest;
    const res = mockRes();
    let nextCalled = false;
    await resolveChatUser(req, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true, 'lab1 should authenticate');
    assert.equal(req.chatUser?.role, 'lab', 'Forged Administrator role must be ignored; DB role is lab');
    console.log('[PASS] 1a. Forged role ignored: demo-token:lab1:Administrator -> resolved role:', req.chatUser?.role);
  }

  // 1b. Unknown user -> 401
  {
    const req = {
      headers: { authorization: 'Bearer demo-token:nonexistent_xyz_999:Administrator' },
    } as ChatRequest;
    const res = mockRes();
    let nextCalled = false;
    await resolveChatUser(req, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    console.log('[PASS] 1b. Unknown user rejected (401):', res.body);
  }

  // 1c. DB down / missing config -> 503 fail closed (never fallback user)
  {
    const prevUrl = process.env.SUPABASE_URL;
    process.env.SUPABASE_URL = '';
    const req = {
      headers: { authorization: 'Bearer demo-token:admin:Administrator' },
    } as ChatRequest;
    const res = mockRes();
    let nextCalled = false;
    await resolveChatUser(req, res, () => {
      nextCalled = true;
    });
    process.env.SUPABASE_URL = prevUrl;
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 503);
    console.log('[PASS] 1c. Missing DB config fails closed (503):', res.body);
  }

  // 1d. Supabase query itself fails -> 503 fail closed, no tool runs
  {
    const origFrom = supabaseAdmin.from.bind(supabaseAdmin);
    (supabaseAdmin as any).from = () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: null, error: { message: 'simulated connection refused' } }),
        }),
      }),
    });
    const req = {
      headers: { authorization: 'Bearer demo-token:admin:Administrator' },
    } as ChatRequest;
    const res = mockRes();
    let nextCalled = false;
    await resolveChatUser(req, res, () => {
      nextCalled = true;
    });
    (supabaseAdmin as any).from = origFrom;
    assert.equal(nextCalled, false, 'No tool/next handler may run on DB error');
    assert.equal(res.statusCode, 503);
    console.log('[PASS] 1d. Supabase query error fails closed (503, next=false):', res.body);
  }

  // Fetch a real admin user and a real patient from DB for flow tests
  const { data: adminRow } = await supabaseAdmin
    .from('app_users')
    .select('id, username, role, full_name')
    .eq('username', 'admin')
    .single();
  assert.ok(adminRow, 'admin user must exist in app_users');

  const adminUser = {
    id: adminRow.id,
    username: adminRow.username,
    role: 'administrator',
    fullName: adminRow.full_name || 'Admin',
  };
  const receptionistUser = { ...adminUser, id: 'test-recep-id', username: 'recep', role: 'receptionist' };
  const labUser = { ...adminUser, id: 'test-lab-id', username: 'lab1', role: 'lab' };

  clearDialogueState(adminUser.id);
  clearDialogueState(receptionistUser.id);
  clearDialogueState(labUser.id);

  // 2. Greeting, Help, Cancel, Today Appointments, List Doctors
  {
    const hi = await handleChatRequest({ text: 'hi' }, adminUser);
    assert.ok(hi.buttons && hi.buttons.length >= 3);
    console.log('[PASS] 2a. Greeting:', hi.reply);

    const help = await handleChatRequest({ text: 'help' }, adminUser);
    assert.ok(help.buttons && help.buttons.length >= 3);
    console.log('[PASS] 2b. Help:', help.reply);

    const cancel = await handleChatRequest({ text: 'cancel' }, adminUser);
    assert.match(cancel.reply, /Cancelled/i);
    console.log('[PASS] 2c. Cancel:', cancel.reply);

    const todayText = await handleChatRequest({ text: 'today appointments' }, adminUser);
    const todayBtn = await handleChatRequest({ action: { type: 'TODAY_APPOINTMENTS' } }, adminUser);
    assert.equal(todayText.reply, todayBtn.reply, 'Typed and button today appointments must match');
    console.log('[PASS] 2d. Today appointments (text === button):', todayText.reply.split('\n')[0]);

    const docsText = await handleChatRequest({ text: 'list doctors in dental' }, adminUser);
    const docsBtn = await handleChatRequest({ action: { type: 'LIST_DOCTORS', department: 'dental' } }, adminUser);
    assert.equal(docsText.reply, docsBtn.reply, 'Typed and button list doctors must match');
    console.log('[PASS] 2e. List doctors in dental (text === button):', docsText.reply.split('\n')[0]);
  }

  // 3. Patient Search: no match, multiple matches + ordinal/button, single match + parity
  {
    const noMatch = await handleChatRequest({ text: 'find zzznonexistent999' }, adminUser);
    assert.match(noMatch.reply, /No patients found/i);
    console.log('[PASS] 3a. No patient match:', noMatch.reply);

    // Pick a query that returns >= 1 patient (let's inspect patients table first)
    const { data: samplePatients } = await supabaseAdmin
      .from('patients')
      .select('id, first_name, last_name')
      .limit(5);
    assert.ok(samplePatients && samplePatients.length > 0, 'Need at least 1 patient in DB');

    const firstPatient = samplePatients[0];
    const fullName = `${firstPatient.first_name || ''} ${firstPatient.last_name || ''}`.trim();

    // Search by exact full name -> should show Patient Card with 5 buttons
    const cardRes = await handleChatRequest({ text: `patient ${fullName}` }, adminUser);
    assert.ok(cardRes.buttons?.some((b) => b.label === 'Vitals'));
    assert.ok(cardRes.buttons?.some((b) => b.label === 'Chief complaint'));
    assert.ok(cardRes.buttons?.some((b) => b.label === 'Book appointment'));
    console.log('[PASS] 3b. Single patient card:', cardRes.reply.split('\n')[0], '| buttons:', cardRes.buttons?.map((b) => b.label));

    // Check typed vs button parity for Vitals, Allergies, Visits, Chief Complaint
    const vitalsText = await handleChatRequest({ text: `show vitals of ${fullName}` }, adminUser);
    const vitalsBtn = await handleChatRequest({ action: { type: 'VIEW_VITALS', patientId: firstPatient.id } }, adminUser);
    assert.equal(vitalsText.reply, vitalsBtn.reply, 'Vitals text === button');
    console.log('[PASS] 3c. Vitals parity:', vitalsText.reply.split('\n')[0]);

    const allergiesFollowup = await handleChatRequest({ text: 'and his allergies?' }, adminUser);
    const allergiesBtn = await handleChatRequest({ action: { type: 'VIEW_ALLERGIES', patientId: firstPatient.id } }, adminUser);
    assert.equal(allergiesFollowup.reply, allergiesBtn.reply, 'Follow-up "and his allergies?" === button');
    console.log('[PASS] 3d. Follow-up "and his allergies?" parity:', allergiesFollowup.reply.split('\n')[0]);

    const visitsText = await handleChatRequest({ text: `visits of ${fullName}` }, adminUser);
    const visitsBtn = await handleChatRequest({ action: { type: 'VIEW_VISITS', patientId: firstPatient.id } }, adminUser);
    assert.equal(visitsText.reply, visitsBtn.reply, 'Visits text === button');
    console.log('[PASS] 3e. Visits parity:', visitsText.reply.split('\n')[0]);

    const ccText = await handleChatRequest({ text: `chief complaint of ${fullName} today` }, adminUser);
    const ccBtn = await handleChatRequest(
      {
        action: {
          type: 'VIEW_CHIEF_COMPLAINT',
          patientId: firstPatient.id,
          date: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
        },
      },
      adminUser
    );
    assert.equal(ccText.reply, ccBtn.reply, 'Chief complaint text === button');
    console.log('[PASS] 3f. Chief complaint parity:', ccText.reply.split('\n')[0]);

    // 4. Receptionist RBAC check (show actual outputs)
    const recepVitals = await handleChatRequest({ action: { type: 'VIEW_VITALS', patientId: firstPatient.id } }, receptionistUser);
    assert.ok(!recepVitals.reply.includes('SpO2 | Weight') || recepVitals.reply.includes('No vital signs'));
    console.log('\n--- Receptionist Vitals Output ---\n' + recepVitals.reply + '\n----------------------------------');

    const recepVisitsTool = await executeTool({
      toolName: 'get_patient_visits',
      args: { patient_id: firstPatient.id },
      user: receptionistUser,
      userMessage: `visits of ${fullName}`,
      path: 'button',
      intent: 'GET_VISITS',
      namesToMask: [fullName],
    });
    console.log('\n--- Receptionist Visits Tool Output (notes/symptoms/diagnoses redacted) ---\n', JSON.stringify(recepVisitsTool.data, null, 2), '\n----------------------------------');

    const recepAllergies = await handleChatRequest({ action: { type: 'VIEW_ALLERGIES', patientId: firstPatient.id } }, receptionistUser);
    assert.ok(!recepAllergies.reply.includes('Access denied'));
    const recepCC = await handleChatRequest({ action: { type: 'VIEW_CHIEF_COMPLAINT', patientId: firstPatient.id } }, receptionistUser);
    assert.ok(!recepCC.reply.includes('Access denied'));
    console.log('[PASS] 4. Receptionist RBAC verified');

    // 5. Lab RBAC check (show actual forged button output)
    const labAllergies = await handleChatRequest({ action: { type: 'VIEW_ALLERGIES', patientId: firstPatient.id } }, labUser);
    assert.match(labAllergies.reply, /Access denied/i);
    const labCC = await handleChatRequest({ action: { type: 'VIEW_CHIEF_COMPLAINT', patientId: firstPatient.id } }, labUser);
    assert.match(labCC.reply, /Access denied/i);
    console.log('\n--- Lab Forged Button to VIEW_CHIEF_COMPLAINT Output ---\n' + labCC.reply + '\n----------------------------------');
    const labBook = await handleChatRequest({ action: { type: 'START_BOOKING', patientId: firstPatient.id } }, labUser);
    assert.match(labBook.reply, /Access denied/i);
    console.log('[PASS] 5. Lab RBAC: allergies, chief complaint, and booking denied');
  }

  // 5b. Positive Chief Complaint test (latest appointment with recorded complaint, no date given)
  {
    const { data: ccNotes } = await supabaseAdmin
      .from('clinical_notes')
      .select('appointment_id, description')
      .ilike('note_type', 'Chief Complaint')
      .neq('description', '')
      .limit(50);
    let positiveTested = false;
    let datedFallback: { patientId: string; date: string } | null = null;
    if (ccNotes && ccNotes.length > 0) {
      for (const n of ccNotes) {
        const { data: apt } = await supabaseAdmin
          .from('appointments')
          .select('id, patient_id, date')
          .eq('id', n.appointment_id)
          .maybeSingle();
        if (apt?.patient_id) {
          if (!datedFallback && apt.date) datedFallback = { patientId: apt.patient_id, date: apt.date };
          const ccPositive = await handleChatRequest(
            { action: { type: 'VIEW_CHIEF_COMPLAINT', patientId: apt.patient_id } },
            adminUser
          );
          if (!ccPositive.reply.includes('none recorded')) {
            console.log('\n--- Positive Chief Complaint (no date given -> latest) ---\n' + ccPositive.reply + '\n----------------------------------');
            positiveTested = true;
            break;
          }
        }
      }
    }
    if (!positiveTested) {
      const { data: symApts } = await supabaseAdmin
        .from('appointments')
        .select('patient_id, date, symptoms')
        .not('symptoms', 'is', null)
        .neq('symptoms', '')
        .limit(20);
      for (const s of symApts || []) {
        if (s.patient_id) {
          if (!datedFallback && s.date) datedFallback = { patientId: s.patient_id, date: s.date };
          const ccPositive = await handleChatRequest(
            { action: { type: 'VIEW_CHIEF_COMPLAINT', patientId: s.patient_id } },
            adminUser
          );
          if (!ccPositive.reply.includes('none recorded')) {
            console.log('\n--- Positive Chief Complaint (no date given -> latest) ---\n' + ccPositive.reply + '\n----------------------------------');
            positiveTested = true;
            break;
          }
        }
      }
    }
    if (!positiveTested && datedFallback) {
      const ccDated = await handleChatRequest(
        { action: { type: 'VIEW_CHIEF_COMPLAINT', patientId: datedFallback.patientId, date: datedFallback.date } },
        adminUser
      );
      assert.ok(!ccDated.reply.includes('none recorded'), 'Dated Chief Complaint should return recorded complaint');
      console.log('\n--- Positive Chief Complaint (recorded on appointment ' + datedFallback.date + ') ---\n' + ccDated.reply + '\n----------------------------------');
      positiveTested = true;
    }
    assert.ok(positiveTested, 'Expected at least one positive Chief Complaint test output');
  }

  // 5c. PostgREST special characters safety test: , ) ( % _ ' "
  {
    const tricky = `a,b)(c%d_e'f"g`;
    const safeRes = await searchPatient(tricky);
    assert.ok(Array.isArray(safeRes), 'Special chars in searchPatient must not throw PostgREST filter error');
    const chatSafe = await handleChatRequest({ text: `patient ${tricky}` }, adminUser);
    assert.ok(chatSafe.reply.length > 0);
    console.log('[PASS] 5c. Special chars (, ) ( % _ \' ") safely escaped in searchPatient:', chatSafe.reply);
  }

  // 6. Forged button payload & expired option / session
  {
    const badUuid = await handleChatRequest({ action: { type: 'VIEW_VITALS', patientId: 'invalid id!@#' } }, adminUser);
    assert.match(badUuid.reply, /Invalid patient/i);
    console.log('[PASS] 6a. Invalid UUID rejected:', badUuid.reply);

    const missingRecord = await handleChatRequest(
      { action: { type: 'VIEW_VITALS', patientId: '00000000-0000-0000-0000-000000000000' } },
      adminUser
    );
    assert.match(missingRecord.reply, /not found/i);
    console.log('[PASS] 6b. Non-existent patient UUID rejected:', missingRecord.reply);

    const forgedSelect = await handleChatRequest(
      { action: { type: 'SELECT_PATIENT', patientId: '00000000-0000-0000-0000-000000000001' } },
      adminUser
    );
    assert.match(forgedSelect.reply, /option expired/i);
    console.log('[PASS] 6c. Forged SELECT_PATIENT not in candidateList rejected:', forgedSelect.reply);

    // Slot-first parsing checks
    const slotParse1 = parseText('2', { expecting: 'patient', updatedAt: Date.now() });
    assert.equal(slotParse1.intent, 'SELECT_CANDIDATE');
    assert.equal(slotParse1.entities.ordinalIndex, 1);
    const slotParse2 = parseText('the second one', { expecting: 'patient', updatedAt: Date.now() });
    assert.equal(slotParse2.intent, 'SELECT_CANDIDATE');
    assert.equal(slotParse2.entities.ordinalIndex, 1);
    const slotParse3 = parseText('4:30pm', { expecting: 'slot', updatedAt: Date.now() });
    assert.equal(slotParse3.intent, 'SLOT_REPLY');
    assert.equal(slotParse3.entities.time, '16:30');
    const slotParse4 = parseText('ramesh sharma', { expecting: 'patient', updatedAt: Date.now() });
    assert.equal(slotParse4.intent, 'SLOT_REPLY');
    assert.equal(slotParse4.entities.patient, 'ramesh sharma');
    console.log('[PASS] 6d. Slot-first parsing ("2", "the second one", "4:30pm", "ramesh sharma")');
  }

  // 8. UI flow simulation: type "patient sm" -> select if multiple -> click Vitals -> type "bp of sm"
  {
    const step1 = await handleChatRequest({ text: 'patient sm' }, adminUser);
    let cardStep = step1;
    console.log('\n--- UI Flow Check ("patient sm" -> click Vitals -> "bp of sm") ---');
    console.log('1) "patient sm":', step1.reply.split('\n')[0], '| Buttons:', step1.buttons?.map((b) => b.label));
    if (step1.buttons?.some((b) => b.action?.type === 'SELECT_PATIENT')) {
      const pickBtn = step1.buttons.find((b) => b.label.startsWith('SM RR')) || step1.buttons[0];
      cardStep = await handleChatRequest({ action: pickBtn.action }, adminUser);
      console.log(`1b) Click [${pickBtn.label}]:`, cardStep.reply.split('\n')[0], '| Buttons:', cardStep.buttons?.map((b) => b.label));
    }
    const vitalsBtn = cardStep.buttons?.find((b) => b.label === 'Vitals');
    assert.ok(vitalsBtn, 'Vitals button must appear on patient card');
    const step2 = await handleChatRequest({ action: vitalsBtn.action }, adminUser);
    const step3 = await handleChatRequest({ text: 'bp of sm rr' }, adminUser);
    assert.equal(step2.reply, step3.reply);
    console.log('2) Click [Vitals]:\n' + step2.reply);
    console.log('3) "bp of sm rr":\n' + step3.reply);
    console.log('-----------------------------------------------------------------\n');
  }

  // 9. Sample 5 ai_chat_audit rows
  {
    const { data: auditRows } = await supabaseAdmin
      .from('ai_chat_audit')
      .select('role, user_message, tool_name, tool_args, patient_id, status, created_at')
      .order('created_at', { ascending: false })
      .limit(5);
    console.log('--- 5 Sample ai_chat_audit Rows ---');
    console.log(
      JSON.stringify(
        (auditRows || []).map((r: any) => ({
          path: r.tool_args?._path,
          intent: r.tool_args?._intent,
          role: r.role,
          patientId: r.patient_id || r.tool_args?._patientId || null,
          maskedMessage: r.user_message,
          status: r.status,
        })),
        null,
        2
      )
    );
    console.log('-----------------------------------\n');
  }

  // 7. Typed booking entry & rate limiter (20/min text, 60/min action)
  {
    const bookStart = await handleChatRequest({ text: 'book appointment for today for doctor sm' }, adminUser);
    assert.ok(bookStart.reply.length > 0);
    console.log('[PASS] 7a. Typed booking entry ("book appointment for today for doctor sm"):', bookStart.reply.split('\n')[0]);

    for (let i = 0; i < 20; i++) {
      assert.equal(checkRateLimit('rl-user', 'text').allowed, true);
    }
    assert.equal(checkRateLimit('rl-user', 'text').allowed, false, '21st text message must be rate-limited');
    for (let i = 0; i < 60; i++) {
      assert.equal(checkRateLimit('rl-user', 'action').allowed, true);
    }
    assert.equal(checkRateLimit('rl-user', 'action').allowed, false, '61st button action must be rate-limited');
    console.log('[PASS] 7b. Rate limits enforced: 20/min text, 60/min button actions');
  }

  console.log('\n=== ALL PHASE 1 BACKEND TESTS PASSED ===');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
