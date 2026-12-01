/**
 * nlu_guards.test.ts
 *
 * Tests Code Guards 1-4 with live ONNX inference (initOnnxNlu).
 * Run with: npx --prefix backend ts-node backend/src/modules/chat/nlu_guards.test.ts
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

import { initOnnxNlu, predictWithOnnx } from './nlu/onnxNlu';
import { handleChatRequest } from './nlu/agent';
import { clearDialogueState, upsertDialogueState } from './nlu/dialogueState';
import { supabaseAdmin } from '../../lib/supabase';

async function runTests() {
  console.log('=== CODE GUARDS (1-4) VERIFICATION TRANSCRIPT ===\n');

  const ok = await initOnnxNlu();
  assert.equal(ok, true, 'model.onnx must load');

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

  // 1. Guard 1: Pre-model overrides in every context
  {
    upsertDialogueState(adminUser.id, { expecting: 'slot', booking: { doctorId: '1781891521192', doctorName: 'Dr. SM2 M', date: '2026-12-01' } });
    const c1 = await handleChatRequest({ text: 'cancel' }, adminUser);
    assert.match(c1.reply, /Cancelled/i);
    console.log('[PASS] Guard 1a ("cancel" while expecting=slot):', c1.reply);

    upsertDialogueState(adminUser.id, { expecting: 'date', booking: { doctorId: '1781891521192', doctorName: 'Dr. SM2 M' } });
    const c2 = await handleChatRequest({ text: 'stop booking now' }, adminUser);
    assert.match(c2.reply, /Cancelled/i);
    console.log('[PASS] Guard 1b ("stop booking now" while expecting=date):', c2.reply);

    upsertDialogueState(adminUser.id, { expecting: 'patient', booking: { doctorId: '1781891521192', doctorName: 'Dr. SM2 M', date: '2026-12-01' } });
    const c3 = await handleChatRequest({ text: 'nevermind' }, adminUser);
    assert.match(c3.reply, /Cancelled/i);
    console.log('[PASS] Guard 1c ("nevermind" while expecting=patient):', c3.reply);

    const h1 = await handleChatRequest({ text: 'list supported commands' }, adminUser);
    assert.match(h1.reply, /actions I can help you with/i);
    console.log('[PASS] Guard 1d ("list supported commands"):', h1.reply);
  }

  // 2. Guard 2: Post-model slot validation
  {
    upsertDialogueState(adminUser.id, {
      expecting: 'date',
      booking: { doctorId: '1781891521192', doctorName: 'Dr. SM2 M' },
    });
    const sw = await handleChatRequest({ text: 'switch doctor' }, adminUser);
    assert.match(sw.reply, /which doctor/i);
    console.log('[PASS] Guard 2a ("switch doctor" while expecting=date, rejected FILL_DATE):', sw.reply);

    upsertDialogueState(adminUser.id, {
      expecting: 'slot',
      lastDoctorId: '1781891521192',
      lastDoctorName: 'Dr. SM2 M',
      booking: { doctorId: '1781891521192', doctorName: 'Dr. SM2 M', date: '2026-12-01', patientId: '1774933099034', patientName: 'SM RR' },
    });
    const slots = await handleChatRequest({ text: 'show me all available slots for this doctor' }, adminUser);
    assert.match(slots.reply, /Available slots for \*\*Dr\. SM2 M\*\*/i);
    console.log('[PASS] Guard 2b ("show me all available slots for this doctor" while expecting=slot):', slots.reply.split('\n')[0]);
  }

  // 3. Guard 3: Consistency rules + drug name guard + missing patient prompt
  {
    clearDialogueState(adminUser.id);
    const pastVisits = await handleChatRequest({ text: 'past appts for SM RR' }, adminUser);
    assert.match(pastVisits.reply, /recent visits for \*\*SM RR\*\*/i);
    console.log('[PASS] Guard 3a ("past appts for SM RR" -> GET_VISITS):', pastVisits.reply.split('\n')[0]);

    const drug1 = await handleChatRequest({ text: 'is ibuprofen safe for kids' }, adminUser);
    assert.match(drug1.reply, /recognize that request/i);
    console.log('[PASS] Guard 3b ("is ibuprofen safe for kids" -> UNKNOWN, never searched as patient):', drug1.reply);

    const drug2 = await handleChatRequest({ text: 'prescribe dosage of amoxicillin' }, adminUser);
    assert.match(drug2.reply, /recognize that request/i);
    console.log('[PASS] Guard 3c ("prescribe dosage of amoxicillin" -> UNKNOWN):', drug2.reply);

    clearDialogueState(adminUser.id);
    const noPat = await handleChatRequest({ text: 'show vitals' }, adminUser);
    assert.match(noPat.reply, /Which patient/i);
    console.log('[PASS] Guard 3d ("show vitals" with no patient/lastPatient):', noPat.reply);
  }

  // 4. Guard 4: Margin & confidence fields + actual medium-confidence "Did you mean?" behavior
  {
    clearDialogueState(adminUser.id);
    const pred = await predictWithOnnx('latest vitlas for saurabh dutta', 'none', 'none');
    assert.ok(pred && typeof pred.margin === 'number' && typeof pred.top2Intent === 'string');
    console.log('[PASS] Guard 4 (ONNX margin & top2Intent):', {
      intent: pred.intent,
      conf: Number(pred.confidence.toFixed(4)),
      top2: pred.top2Intent,
      margin: Number(pred.margin.toFixed(4)),
    });

    const medRes = await handleChatRequest({ text: 'latest vitlas for saurabh dutta' }, adminUser);
    assert.match(medRes.reply, /Did you mean:/i);
    assert.ok(medRes.buttons && medRes.buttons.length >= 2);
    console.log('[PASS] Guard 4b (medium-confidence actual reply + buttons):', JSON.stringify(medRes));
  }

  // 5. Follow-up overrides: cancel existing appointment & help me find patient
  {
    clearDialogueState(adminUser.id);
    const cancelAppt = await handleChatRequest({ text: 'cancel the appointment of ramesh' }, adminUser);
    assert.match(cancelAppt.reply, /not supported/i);
    console.log('[PASS] Follow-up 2a ("cancel the appointment of ramesh"):', JSON.stringify(cancelAppt));

    const helpFind = await handleChatRequest({ text: 'help me find patient ramesh' }, adminUser);
    assert.ok(!/actions I can help you with/i.test(helpFind.reply), 'must NOT trigger HELP override');
    console.log('[PASS] Follow-up 2b ("help me find patient ramesh"):', JSON.stringify({ reply: helpFind.reply, buttons: helpFind.buttons?.map((b) => b.label) }));
  }

  // 6. Re-test earlier confident failures
  {
    const earlierFailures = [
      'kindly overview of patient imran jackson',
      'overview of pt cd ef please',
      'pls get patient ritika dutta',
      'can you locate pt olivia?',
      'openings for physician Sophia Upadhyay on 26/11',
    ];
    for (const q of earlierFailures) {
      clearDialogueState(adminUser.id);
      const res = await handleChatRequest({ text: q }, adminUser);
      assert.ok(!/actions I can help you with/i.test(res.reply), `must NOT fall back to HELP for "${q}"`);
      console.log(`[PASS] Re-test "${q}":`, JSON.stringify({ reply: res.reply.split('\n')[0], buttons: res.buttons?.map((b) => b.label) }));
    }
  }

  console.log('\n=== ALL CODE GUARD TESTS PASSED ===');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('GUARD TEST FAILED:', err);
  process.exit(1);
});

