/**
 * nlu/onnxNlu.ts
 *
 * In-process ONNX inference wrapper using `onnxruntime-node`.
 * Loads model.onnx, vocab.json, and labels.json from `artifacts/`.
 * Never crashes the server if model.onnx is not present — returns null so
 * agent.ts seamlessly falls back to ruleEngine.ts.
 */
import crypto from 'node:crypto';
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

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function resetOnnxNluForTest(): void {
  session = null;
  vocab = null;
  intents = [];
  entityTags = [];
}

export async function initOnnxNlu(dirOverride?: string): Promise<boolean> {
  if (session && !dirOverride) return true;
  const dir = dirOverride || resolveArtifactsDir();
  if (!dir) {
    console.warn('[onnxNlu] model.onnx not found in artifacts — using ruleEngine fallback');
    return false;
  }

  try {
    const manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      console.warn('[onnxNlu] Refusing to load model: manifest.json missing — using ruleEngine fallback');
      session = null;
      return false;
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const expectedHashes = manifest?.sha256 || {};
    for (const file of ['model.onnx', 'vocab.json', 'labels.json']) {
      const fp = path.join(dir, file);
      if (!fs.existsSync(fp)) {
        console.warn(`[onnxNlu] Refusing to load model: ${file} missing — using ruleEngine fallback`);
        session = null;
        return false;
      }
      const actual = sha256File(fp);
      if (!expectedHashes[file] || actual !== expectedHashes[file]) {
        console.warn(`[onnxNlu] Refusing to load model: sha256 mismatch for ${file} — using ruleEngine fallback`);
        session = null;
        return false;
      }
    }

    const vocabData = JSON.parse(fs.readFileSync(path.join(dir, 'vocab.json'), 'utf8'));
    const labelsData = JSON.parse(fs.readFileSync(path.join(dir, 'labels.json'), 'utf8'));
    const actualVocabSize = Object.keys(vocabData.vocab || {}).length;
    if (
      typeof manifest.vocab_size !== 'number' ||
      typeof manifest.word_emb_rows !== 'number' ||
      actualVocabSize !== manifest.vocab_size ||
      manifest.vocab_size !== manifest.word_emb_rows
    ) {
      console.warn(
        `[onnxNlu] Refusing to load model: vocab_size (${actualVocabSize}) / manifest.vocab_size (${manifest.vocab_size}) / word_emb_rows (${manifest.word_emb_rows}) mismatch — using ruleEngine fallback`
      );
      session = null;
      return false;
    }

    ortModule = await import('onnxruntime-node');
    vocab = vocabData.vocab;
    intents = labelsData.intents || [];
    entityTags = labelsData.entities || [];

    session = await ortModule.InferenceSession.create(path.join(dir, 'model.onnx'), {
      executionProviders: ['cpu'],
    });
    console.log(`[onnxNlu] Loaded model.onnx (${intents.length} intents, vocab=${actualVocabSize}, sha256 verified)`);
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

