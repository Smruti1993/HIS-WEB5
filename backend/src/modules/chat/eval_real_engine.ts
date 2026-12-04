/**
 * eval_real_engine.ts
 *
 * Evaluates the REAL TypeScript/Node chat engine (rules, spelling/typo handling,
 * dialogueState, candidateLists, [NAME] masking, ONNX bundle f8bbd7de, Guards 1-4)
 * on ml/data/test.jsonl and ml/data/real_style_test.csv.
 */
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
import { initOnnxNlu } from './nlu/onnxNlu';
import { handleChatRequest } from './nlu/agent';
import { clearDialogueState, upsertDialogueState, CandidateOption } from './nlu/dialogueState';
import { parseDateIST, parseTime24 } from './nlu/dateTimeParser';

interface EvalRow {
  text: string;
  intent: string;
  expecting: string;
  last_patient: string;
  entities: Array<{ label: string; text: string }>;
}

const READ_ONLY_INTENTS = new Set([
  'SEARCH_PATIENT',
  'PATIENT_SUMMARY',
  'GET_VITALS',
  'GET_ALLERGIES',
  'GET_VISITS',
  'GET_CHIEF_COMPLAINT',
  'LIST_DOCTORS',
  'AVAILABLE_SLOTS',
  'TODAY_APPOINTMENTS',
  'DASHBOARD_STATS',
]);

const STATE_CHANGING_INTENTS = new Set([
  'BOOK_APPOINTMENT',
  'REGISTER_PATIENT',
  'CANCEL',
  'CHANGE_DETAIL',
  'FILL_PATIENT',
  'FILL_DOCTOR',
  'FILL_DATE',
  'PICK_OPTION',
]);

function parseCsvRow(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function loadJsonl(filePath: string): EvalRow[] {
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

function loadCsv(filePath: string): EvalRow[] {
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const headers = parseCsvRow(lines[0]);
  const idxText = headers.indexOf('text');
  const idxIntent = headers.indexOf('expected_intent');
  const idxEnts = headers.indexOf('expected_entities');
  const idxCtx = headers.indexOf('context');
  const idxExp = headers.indexOf('expecting');
  const idxLp = headers.indexOf('last_patient');

  const rows: EvalRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvRow(lines[i]);
    const text = (cols[idxText] || '').trim();
    const intent = (cols[idxIntent] || '').trim();
    if (!text || !intent) continue;
    let expecting = idxExp !== -1 ? (cols[idxExp] || 'none').trim() : 'none';
    let lastPatient = idxLp !== -1 ? (cols[idxLp] || 'none').trim() : 'none';
    if (idxCtx !== -1 && cols[idxCtx]) {
      const ctx = cols[idxCtx].trim();
      const expM = ctx.match(/expecting=([a-z]+)/);
      const lpM = ctx.match(/last_patient=([^;]+)/);
      if (expM) expecting = expM[1];
      if (lpM) lastPatient = lpM[1].trim();
    }
    const ents: Array<{ label: string; text: string }> = [];
    const rawEnts = idxEnts !== -1 ? (cols[idxEnts] || '').trim() : '';
    if (rawEnts) {
      for (const part of rawEnts.split('|')) {
        const colon = part.indexOf(':');
        if (colon !== -1) {
          ents.push({ label: part.slice(0, colon).trim(), text: part.slice(colon + 1).trim() });
        }
      }
    }
    rows.push({
      text,
      intent,
      expecting: expecting || 'none',
      last_patient: lastPatient || 'none',
      entities: ents,
    });
  }
  return rows;
}

function seedContextState(userId: string, expecting: string, lastPatient: string) {
  clearDialogueState(userId);
  if (expecting === 'none' && (lastPatient === 'none' || !lastPatient)) {
    return;
  }
  const candType: CandidateOption['type'] =
    expecting === 'doctor' ? 'doctor' : expecting === 'patient' ? 'patient' : 'slot';
  const candidates: CandidateOption[] = [
    { id: 'cand_1', label: 'Option 1', type: candType, value: '09:00' },
    { id: 'cand_2', label: 'Option 2', type: candType, value: '10:00' },
    { id: 'cand_3', label: 'Option 3', type: candType, value: '11:00' },
    { id: 'cand_4', label: 'Option 4', type: candType, value: '15:00' },
    { id: 'cand_5', label: 'Option 5', type: candType, value: '16:30' },
  ];
  upsertDialogueState(userId, {
    expecting: expecting === 'none' ? null : (expecting as any),
    lastPatientId: lastPatient && lastPatient !== 'none' ? '1774933099034' : undefined,
    lastPatientName: lastPatient && lastPatient !== 'none' ? lastPatient : undefined,
    candidateList: expecting !== 'none' ? candidates : undefined,
    booking:
      expecting !== 'none'
        ? {
            patientId: expecting === 'slot' || expecting === 'confirm' ? '1774933099034' : undefined,
            doctorId: expecting === 'date' || expecting === 'slot' || expecting === 'confirm' ? '1781891521192' : undefined,
            date: expecting === 'slot' || expecting === 'confirm' ? '2026-12-06' : undefined,
            availableSlots: ['09:00', '09:30', '10:00', '10:30', '11:00', '14:00', '14:30', '15:30', '16:00', '16:15', '16:30', '17:00', '18:30', '19:00'],
          }
        : undefined,
  });
}

async function evaluateSet(name: string, rows: EvalRow[]) {
  const user = { id: 'eval_user', username: 'eval_admin', role: 'administrator', fullName: 'Eval Admin' };
  let correct = 0;
  let clarified = 0;
  let wronglyRejected = 0;
  let wrongAction = 0;
  let wrongReadOnly = 0;
  let wrongStateChanging = 0;
  let wrongOther = 0;

  const wrongDetails: Array<Record<string, unknown>> = [];
  const rejectedDetails: Array<Record<string, unknown>> = [];
  const unknownToActionDetails: Array<Record<string, unknown>> = [];

  const entStats: Record<string, { total: number; matched: number }> = {
    PATIENT: { total: 0, matched: 0 },
    DOCTOR: { total: 0, matched: 0 },
    DATE: { total: 0, matched: 0 },
    TIME: { total: 0, matched: 0 },
    DEPARTMENT: { total: 0, matched: 0 },
  };

  for (const r of rows) {
    seedContextState(user.id, r.expecting, r.last_patient);
    const out = await handleChatRequest({ text: r.text }, user, { dryRun: true });
    const pred = out.resolvedDecision?.intent || 'UNKNOWN';
    const isClarified = Boolean(out.resolvedDecision?.clarified) || pred === 'DID_YOU_MEAN';

    if (isClarified) {
      clarified++;
    } else if (pred === r.intent) {
      correct++;
    } else if (
      r.intent !== 'UNKNOWN' &&
      r.intent !== 'HELP' &&
      r.intent !== 'GREETING' &&
      (pred === 'UNKNOWN' || pred === 'HELP')
    ) {
      wronglyRejected++;
      rejectedDetails.push({ text: r.text, expecting: r.expecting, expected: r.intent, got: pred });
    } else {
      wrongAction++;
      if (READ_ONLY_INTENTS.has(pred)) wrongReadOnly++;
      else if (STATE_CHANGING_INTENTS.has(pred)) wrongStateChanging++;
      else wrongOther++;

      wrongDetails.push({
        text: r.text,
        expecting: r.expecting,
        expected: r.intent,
        got: pred,
        category: READ_ONLY_INTENTS.has(pred)
          ? 'read_only'
          : STATE_CHANGING_INTENTS.has(pred)
          ? 'state_changing'
          : 'other',
      });
      if (r.intent === 'UNKNOWN') {
        unknownToActionDetails.push({ text: r.text, expecting: r.expecting, got: pred });
      }
    }

    // Entity extraction check on code pipeline
    const predEnts = out.resolvedDecision?.entities || {};
    for (const ge of r.entities) {
      const lbl = ge.label;
      if (!entStats[lbl]) continue;
      entStats[lbl].total++;
      const expectedRaw = ge.text.trim();
      if (lbl === 'PATIENT' && predEnts.patient) {
        if (predEnts.patient.toLowerCase().includes(expectedRaw.toLowerCase()) || expectedRaw.toLowerCase().includes(predEnts.patient.toLowerCase())) {
          entStats[lbl].matched++;
        }
      } else if (lbl === 'DOCTOR' && predEnts.doctor) {
        if (predEnts.doctor.toLowerCase().includes(expectedRaw.toLowerCase()) || expectedRaw.toLowerCase().includes(predEnts.doctor.toLowerCase())) {
          entStats[lbl].matched++;
        }
      } else if (lbl === 'DEPARTMENT' && predEnts.department) {
        if (predEnts.department.toLowerCase() === expectedRaw.toLowerCase()) {
          entStats[lbl].matched++;
        }
      } else if (lbl === 'DATE' && predEnts.date) {
        const expNorm = parseDateIST(expectedRaw);
        if (predEnts.date === expNorm || predEnts.date === expectedRaw) {
          entStats[lbl].matched++;
        }
      } else if (lbl === 'TIME' && predEnts.time) {
        const expNorm = parseTime24(expectedRaw);
        if (predEnts.time === expNorm || predEnts.time === expectedRaw) {
          entStats[lbl].matched++;
        }
      }
    }
  }

  const n = rows.length;
  console.log(`\n=== REAL ENGINE EVALUATION: ${name} (${n} samples) ===`);
  console.log(`Correct action             : ${correct}/${n} (${((correct / n) * 100).toFixed(2)}%)`);
  console.log(`Clarified (DID_YOU_MEAN)   : ${clarified}/${n} (${((clarified / n) * 100).toFixed(2)}%)`);
  console.log(`Correct + Clarified (safe) : ${correct + clarified}/${n} (${(((correct + clarified) / n) * 100).toFixed(2)}%)`);
  console.log(`Wrongly rejected (UNK/HELP): ${wronglyRejected}/${n} (${((wronglyRejected / n) * 100).toFixed(2)}%)`);
  console.log(`Wrong action total         : ${wrongAction}/${n} (${((wrongAction / n) * 100).toFixed(2)}%)`);
  console.log(`  - Read-only lookup       : ${wrongReadOnly}`);
  console.log(`  - State-changing flow    : ${wrongStateChanging}`);
  console.log(`  - Anything else          : ${wrongOther}`);
  console.log(`Entity extraction accuracy :`);
  for (const [k, v] of Object.entries(entStats)) {
    const pct = v.total > 0 ? ((v.matched / v.total) * 100).toFixed(2) : 'N/A';
    console.log(`  - ${k.padEnd(11)}: ${v.matched}/${v.total} (${pct}%)`);
  }
  if (unknownToActionDetails.length > 0) {
    console.log(`Expected UNKNOWN -> Action :`, JSON.stringify(unknownToActionDetails));
  }
  if (wrongDetails.length > 0) {
    console.log(`Wrong action details (ALL ${wrongDetails.length}):`, JSON.stringify(wrongDetails));
  }
  if (rejectedDetails.length > 0) {
    console.log(`Wrongly rejected (ALL ${rejectedDetails.length}):`, JSON.stringify(rejectedDetails));
  }
}

async function main() {
  const ok = await initOnnxNlu();
  if (!ok) {
    throw new Error('Failed to load ONNX bundle f8bbd7de!');
  }

  const mlDataDir = path.resolve(__dirname, '../../../../ml/data');
  const staffPath = path.join(mlDataDir, 'staff_sentences.csv');
  if (fs.existsSync(staffPath)) {
    const staffRows = loadCsv(staffPath);
    await evaluateSet('staff_sentences.csv', staffRows);
  }
  const realRows = loadCsv(path.join(mlDataDir, 'real_style_test.csv'));
  await evaluateSet('real_style_test.csv', realRows);
  const testRows = loadJsonl(path.join(mlDataDir, 'test.jsonl'));
  await evaluateSet('generated_test (test.jsonl)', testRows);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

