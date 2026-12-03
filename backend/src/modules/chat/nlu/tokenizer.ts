/**
 * nlu/tokenizer.ts
 *
 * Exact TypeScript port of ml/model/tokenizer.py using FNV-1a 32-bit hashing.
 * Must stay 100% identical to Python for parity.
 */

export const MAX_LEN = 48;
export const CHAR_BUCKETS = 4096;
export const CHAR_SLOTS = 4;

export const PAD_TOKEN = '[PAD]';
export const UNK_TOKEN = '[UNK]';
export const CLS_TOKEN = '[CLS]';
export const NAME_TOKEN = '[name]';

/**
 * Deterministic 32-bit FNV-1a hash over UTF-8 bytes.
 * Uses Math.imul for exact 32-bit integer arithmetic parity with Python.
 */
export function fnv1a32(text: string): number {
  const bytes = Buffer.from(text, 'utf8');
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export interface TokenSpan {
  start: number;
  end: number;
}

export function formatNluInput(
  text: string,
  expecting: string = 'none',
  lastPatient: string = 'none'
): string {
  return `context: expecting=${expecting}; last_patient=${lastPatient}\nquestion: ${text}`;
}

export function tokenizeWithSpans(inputStr: string): {
  tokens: string[];
  qSpans: Array<TokenSpan | null>;
} {
  const low = inputStr.toLowerCase();
  const marker = '\nquestion:';
  const idx = low.indexOf(marker);

  let ctxPart = '';
  let qPart = low;

  if (idx !== -1) {
    ctxPart = low.slice(0, idx);
    let qStart = idx + marker.length;
    while (qStart < low.length && low[qStart] === ' ') {
      qStart++;
    }
    qPart = low.slice(qStart);
  }

  const tokens: string[] = [CLS_TOKEN];
  const qSpans: Array<TokenSpan | null> = [null];

  const expMatch = ctxPart.match(/expecting=([a-z]+)/);
  if (expMatch) {
    tokens.push(`ctx_exp_${expMatch[1]}`);
    qSpans.push(null);
  }

  const lpMatch = ctxPart.match(/last_patient=([^\n;]+)/);
  if (lpMatch) {
    const hasLp = lpMatch[1].trim() !== 'none';
    tokens.push(`ctx_lp_${hasLp ? 'yes' : 'no'}`);
    qSpans.push(null);
  }

  const tokenRegex = /\[name\]|[a-z0-9]+|[^\s\w]/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(qPart)) !== null) {
    tokens.push(m[0]);
    qSpans.push({ start: m.index, end: m.index + m[0].length });
  }

  return {
    tokens: tokens.slice(0, MAX_LEN),
    qSpans: qSpans.slice(0, MAX_LEN),
  };
}

export function charNgramsForToken(tok: string): number[] {
  if (
    tok === PAD_TOKEN ||
    tok === UNK_TOKEN ||
    tok === CLS_TOKEN ||
    tok === NAME_TOKEN ||
    tok.startsWith('ctx_')
  ) {
    return new Array(CHAR_SLOTS).fill(0);
  }

  const padded = `<${tok}>`;
  const grams: string[] = [];
  for (const n of [3, 4]) {
    for (let i = 0; i <= Math.max(0, padded.length - n); i++) {
      if (i + n <= padded.length) {
        grams.push(padded.slice(i, i + n));
      }
    }
  }
  if (grams.length === 0) {
    grams.push(padded);
  }

  const buckets: number[] = [];
  for (const g of grams.slice(0, CHAR_SLOTS)) {
    const b = (fnv1a32(g) % (CHAR_BUCKETS - 1)) + 1;
    buckets.push(b);
  }
  while (buckets.length < CHAR_SLOTS) {
    buckets.push(0);
  }
  return buckets.slice(0, CHAR_SLOTS);
}

export interface EncodedNluInput {
  inputIds: number[];
  attentionMask: number[];
  charIds: number[][];
  tokens: string[];
  qSpans: Array<TokenSpan | null>;
}

export function encodeNluInput(
  inputStr: string,
  vocab: Record<string, number>
): EncodedNluInput {
  const { tokens, qSpans } = tokenizeWithSpans(inputStr);
  const inputIds: number[] = [];
  const attentionMask: number[] = [];
  const charIds: number[][] = [];

  const unkId = vocab[UNK_TOKEN] ?? 1;
  const padId = vocab[PAD_TOKEN] ?? 0;

  for (const t of tokens) {
    inputIds.push(vocab[t] ?? unkId);
    attentionMask.push(1);
    charIds.push(charNgramsForToken(t));
  }

  while (inputIds.length < MAX_LEN) {
    inputIds.push(padId);
    attentionMask.push(0);
    charIds.push(new Array(CHAR_SLOTS).fill(0));
  }

  return { inputIds, attentionMask, charIds, tokens, qSpans };
}

