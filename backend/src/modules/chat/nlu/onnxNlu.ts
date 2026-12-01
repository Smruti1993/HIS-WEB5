/**
 * nlu/onnxNlu.ts
 *
 * In-process ONNX inference wrapper using `onnxruntime-node`.
 * Loads model.onnx, vocab.json, and labels.json from `artifacts/`.
 * Never crashes the server if model.onnx is not present — returns null so
 * agent.ts seamlessly falls back to ruleEngine.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_LEN,
  CHAR_SLOTS,
  encodeNluInput,
  formatNluInput,
  TokenSpan,
} from './tokenizer';

export interface OnnxEntitySpan {
  label: string;
  text: string;
  start: number;
  end: number;
}

export interface OnnxNluPrediction {
  intent: string;
  confidence: number;
  top2Intent: string;
  top2Confidence: number;
  margin: number;
  entities: OnnxEntitySpan[];
  latencyMs: number;
}

let session: any = null;
let vocab: Record<string, number> | null = null;
let intents: string[] = [];
let entityTags: string[] = [];
let ortModule: any = null;

function resolveArtifactsDir(): string | null {
  const candidates = [
    path.resolve(__dirname, 'artifacts'),
    path.resolve(process.cwd(), 'ml/artifacts'),
    path.resolve(process.cwd(), '../ml/artifacts'),
  ];
  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'model.onnx')) &&
      fs.existsSync(path.join(dir, 'vocab.json')) &&
      fs.existsSync(path.join(dir, 'labels.json'))
    ) {
      return dir;
    }
  }
  return null;
}

export async function initOnnxNlu(): Promise<boolean> {
  if (session) return true;
  const dir = resolveArtifactsDir();
  if (!dir) {
    console.warn('[onnxNlu] model.onnx not found in artifacts — using ruleEngine fallback');
    return false;
  }

  try {
    ortModule = await import('onnxruntime-node');
    const vocabData = JSON.parse(fs.readFileSync(path.join(dir, 'vocab.json'), 'utf8'));
    const labelsData = JSON.parse(fs.readFileSync(path.join(dir, 'labels.json'), 'utf8'));

    vocab = vocabData.vocab;
    intents = labelsData.intents || [];
    entityTags = labelsData.entities || [];

    session = await ortModule.InferenceSession.create(path.join(dir, 'model.onnx'), {
      executionProviders: ['cpu'],
    });
    console.log(`[onnxNlu] Loaded model.onnx (${intents.length} intents, vocab=${Object.keys(vocab!).length})`);
    return true;
  } catch (err: any) {
    console.warn('[onnxNlu] Failed to load ONNX model (falling back to ruleEngine):', err?.message || err);
    session = null;
    return false;
  }
}

function softmax(arr: Float32Array | number[]): number[] {
  let maxVal = -Infinity;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] > maxVal) maxVal = arr[i];
  }
  const exps = new Array(arr.length);
  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = Math.exp(arr[i] - maxVal);
    exps[i] = v;
    sum += v;
  }
  for (let i = 0; i < exps.length; i++) {
    exps[i] /= sum;
  }
  return exps;
}

function decodeBioEntities(
  rawQuestion: string,
  qSpans: Array<TokenSpan | null>,
  entityLogits: Float32Array,
  numEntityTags: number
): OnnxEntitySpan[] {
  const spans: OnnxEntitySpan[] = [];
  let active: { label: string; start: number; end: number } | null = null;

  for (let t = 0; t < qSpans.length; t++) {
    const sp = qSpans[t];
    if (!sp) {
      if (active) {
        spans.push({
          ...active,
          text: rawQuestion.slice(active.start, active.end),
        });
        active = null;
      }
      continue;
    }

    const offset = t * numEntityTags;
    let bestId = 0;
    let bestScore = -Infinity;
    for (let c = 0; c < numEntityTags; c++) {
      if (entityLogits[offset + c] > bestScore) {
        bestScore = entityLogits[offset + c];
        bestId = c;
      }
    }

    const tag = entityTags[bestId] || 'O';
    if (tag === 'O') {
      if (active) {
        spans.push({ ...active, text: rawQuestion.slice(active.start, active.end) });
        active = null;
      }
      continue;
    }

    const [prefix, label] = tag.split('-');
    if (prefix === 'B' || !active || active.label !== label) {
      if (active) {
        spans.push({ ...active, text: rawQuestion.slice(active.start, active.end) });
      }
      active = { label, start: sp.start, end: sp.end };
    } else {
      active.end = sp.end;
    }
  }

  if (active) {
    spans.push({ ...active, text: rawQuestion.slice(active.start, active.end) });
  }
  return spans;
}

export async function predictWithOnnx(
  questionText: string,
  expecting: string = 'none',
  lastPatient: string = 'none'
): Promise<OnnxNluPrediction | null> {
  if (!session || !vocab || !ortModule) return null;

  const t0 = performance.now();
  const formatted = formatNluInput(questionText, expecting, lastPatient);
  const enc = encodeNluInput(formatted, vocab);

  const flatIds = BigInt64Array.from(enc.inputIds.map((x) => BigInt(x)));
  const flatMask = BigInt64Array.from(enc.attentionMask.map((x) => BigInt(x)));
  const flatChars = BigInt64Array.from(enc.charIds.flat().map((x) => BigInt(x)));

  const feeds = {
    input_ids: new ortModule.Tensor('int64', flatIds, [1, MAX_LEN]),
    attention_mask: new ortModule.Tensor('int64', flatMask, [1, MAX_LEN]),
    char_ids: new ortModule.Tensor('int64', flatChars, [1, MAX_LEN, CHAR_SLOTS]),
  };

  const results = await session.run(feeds);
  const intLogits = results.intent_logits.data as Float32Array;
  const entLogits = results.entity_logits.data as Float32Array;

  const probs = softmax(intLogits);
  let bestIdx = 0;
  let bestProb = -1;
  let secondIdx = 0;
  let secondProb = -1;
  for (let i = 0; i < probs.length; i++) {
    if (probs[i] > bestProb) {
      secondProb = bestProb;
      secondIdx = bestIdx;
      bestProb = probs[i];
      bestIdx = i;
    } else if (probs[i] > secondProb) {
      secondProb = probs[i];
      secondIdx = i;
    }
  }

  const entities = decodeBioEntities(
    questionText,
    enc.qSpans,
    entLogits,
    entityTags.length
  );

  const safeSecondProb = secondProb < 0 ? 0 : secondProb;

  return {
    intent: intents[bestIdx] || 'UNKNOWN',
    confidence: bestProb,
    top2Intent: intents[secondIdx] || 'UNKNOWN',
    top2Confidence: safeSecondProb,
    margin: bestProb - safeSecondProb,
    entities,
    latencyMs: performance.now() - t0,
  };
}

