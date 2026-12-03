"""
tokenizer.py

Word + FNV-1a 32-bit character n-gram hashing tokenizer.
Must stay 100% identical to backend/src/modules/chat/nlu/tokenizer.ts.

Input format:
  "context: expecting=<...>; last_patient=<...>\nquestion: <text>"
"""

import json
import re
from collections import Counter
from pathlib import Path

MAX_LEN = 48
CHAR_BUCKETS = 4096
CHAR_SLOTS = 4

PAD_TOKEN = "[PAD]"
UNK_TOKEN = "[UNK]"
CLS_TOKEN = "[CLS]"
NAME_TOKEN = "[name]"


def fnv1a_32(text: str) -> int:
    """Deterministic 32-bit FNV-1a hash (matches TypeScript Uint32 implementation)."""
    h = 0x811C9DC5
    for b in text.encode("utf-8"):
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def tokenize_with_spans(input_str: str):
    """
    Splits `input_str` into tokens while preserving character offsets
    relative to the `question: ` substring (for BIO entity alignment).
    """
    low = input_str.lower()
    marker = "\nquestion:"
    idx = low.find(marker)
    if idx != -1:
        ctx_part = low[:idx]
        q_start_offset = idx + len(marker)
        # skip leading spaces after "question:"
        while q_start_offset < len(low) and low[q_start_offset] == " ":
            q_start_offset += 1
        q_part = low[q_start_offset:]
    else:
        ctx_part = ""
        q_part = low

    tokens = [CLS_TOKEN]
    q_spans = [None]  # None for non-question tokens (CLS & context)

    # Context tokens: e.g. ctx:exp=slot, ctx:lp=yes/no
    exp_m = re.search(r"expecting=([a-z]+)", ctx_part)
    if exp_m:
        tokens.append(f"ctx_exp_{exp_m.group(1)}")
        q_spans.append(None)
    lp_m = re.search(r"last_patient=([^\n;]+)", ctx_part)
    if lp_m:
        has_lp = lp_m.group(1).strip() != "none"
        tokens.append(f"ctx_lp_{'yes' if has_lp else 'no'}")
        q_spans.append(None)

    # Question tokens with character spans relative to q_part
    for m in re.finditer(r"\[name\]|[a-z0-9]+|[^\s\w]", q_part):
        tokens.append(m.group(0))
        q_spans.append((m.start(), m.end()))

    return tokens[:MAX_LEN], q_spans[:MAX_LEN]


def char_ngrams_for_token(tok: str) -> list:
    if tok in (PAD_TOKEN, UNK_TOKEN, CLS_TOKEN, NAME_TOKEN) or tok.startswith("ctx_"):
        return [0] * CHAR_SLOTS
    padded = f"<{tok}>"
    grams = []
    for n in (3, 4):
        for i in range(max(0, len(padded) - n + 1)):
            grams.append(padded[i : i + n])
    if not grams:
        grams = [padded]
    # Pick deterministic top-4 hashed bucket IDs (1..CHAR_BUCKETS-1, 0 reserved for pad)
    buckets = []
    for g in grams[:CHAR_SLOTS]:
        b = (fnv1a_32(g) % (CHAR_BUCKETS - 1)) + 1
        buckets.append(b)
    while len(buckets) < CHAR_SLOTS:
        buckets.append(0)
    return buckets[:CHAR_SLOTS]


class NluTokenizer:
    def __init__(self, vocab: dict):
        self.vocab = vocab

    @classmethod
    def build_from_texts(cls, inputs: list, max_vocab: int = 8000, min_freq: int = 2):
        counts = Counter()
        for inp in inputs:
            toks, _ = tokenize_with_spans(inp)
            for t in toks:
                if t not in (PAD_TOKEN, UNK_TOKEN, CLS_TOKEN, NAME_TOKEN):
                    counts[t] += 1
        vocab = {PAD_TOKEN: 0, UNK_TOKEN: 1, CLS_TOKEN: 2, NAME_TOKEN: 3}
        for tok, freq in counts.most_common(max_vocab - len(vocab)):
            if freq >= min_freq and tok not in vocab:
                vocab[tok] = len(vocab)
        return cls(vocab)

    def encode(self, input_str: str):
        toks, q_spans = tokenize_with_spans(input_str)
        input_ids = []
        attention_mask = []
        char_ids = []

        unk_id = self.vocab[UNK_TOKEN]
        pad_id = self.vocab[PAD_TOKEN]

        for t in toks:
            input_ids.append(self.vocab.get(t, unk_id))
            attention_mask.append(1)
            char_ids.append(char_ngrams_for_token(t))

        while len(input_ids) < MAX_LEN:
            input_ids.append(pad_id)
            attention_mask.append(0)
            char_ids.append([0] * CHAR_SLOTS)

        return {
            "input_ids": input_ids,
            "attention_mask": attention_mask,
            "char_ids": char_ids,
            "tokens": toks,
            "q_spans": q_spans,
        }

    def save(self, path: Path):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "max_len": MAX_LEN,
                    "char_buckets": CHAR_BUCKETS,
                    "char_slots": CHAR_SLOTS,
                    "vocab": self.vocab,
                },
                f,
                indent=2,
            )

    @classmethod
    def load(cls, path: Path):
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return cls(data["vocab"])

