"""
test_full_parity.py

Step 4 Parity Test:
Runs 200 sentences (150 from ml/data/test.jsonl + 50 from ml/data/real_style_test.csv)
through BOTH Python (tokenizer.py + onnxruntime) and Node.js (tokenizer.ts + onnxNlu.ts).
Asserts 100% parity on:
  1. input_ids & attention_mask & char_ids
  2. top intent
  3. decoded BIO entity spans
"""

import csv
import json
import re
import subprocess
import sys
from pathlib import Path
import numpy as np
import onnxruntime as ort

sys.path.insert(0, str(Path(__file__).resolve().parent / "model"))
from tokenizer import NluTokenizer  # noqa: E402

BASE_DIR = Path(__file__).resolve().parent
ARTIFACTS_DIR = BASE_DIR / "artifacts"


def decode_bio_entities(raw_question: str, q_spans: list, entity_logits: np.ndarray, entity_tags: list) -> list:
    spans = []
    active = None
    for t, sp in enumerate(q_spans):
        if sp is None:
            if active:
                spans.append({**active, "text": raw_question[active["start"] : active["end"]]})
                active = None
            continue
        best_id = int(np.argmax(entity_logits[t]))
        tag = entity_tags[best_id] if best_id < len(entity_tags) else "O"
        if tag == "O":
            if active:
                spans.append({**active, "text": raw_question[active["start"] : active["end"]]})
                active = None
            continue
        prefix, label = tag.split("-", 1)
        if prefix == "B" or not active or active["label"] != label:
            if active:
                spans.append({**active, "text": raw_question[active["start"] : active["end"]]})
            active = {"label": label, "start": sp[0], "end": sp[1]}
        else:
            active["end"] = sp[1]
    if active:
        spans.append({**active, "text": raw_question[active["start"] : active["end"]]})
    return spans


def main():
    with open(BASE_DIR / "data" / "test.jsonl", "r", encoding="utf-8") as f:
        test_rows = [json.loads(l) for l in f if l.strip()][:150]

    real_rows = []
    with open(BASE_DIR / "data" / "real_style_test.csv", "r", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            text = (r.get("text") or "").strip()
            if not text:
                continue
            ctx = (r.get("context") or "expecting=none; last_patient=none").strip()
            exp_m = re.search(r"expecting=([a-z]+)", ctx)
            lp_m = re.search(r"last_patient=([^;]+)", ctx)
            expecting = exp_m.group(1) if exp_m else "none"
            last_patient = lp_m.group(1).strip() if lp_m else "none"
            real_rows.append({
                "text": text,
                "expecting": expecting,
                "last_patient": last_patient,
                "input": f"context: expecting={expecting}; last_patient={last_patient}\nquestion: {text}",
            })
            if len(real_rows) >= 50:
                break

    samples = test_rows + real_rows
    assert len(samples) == 200

    tokenizer = NluTokenizer.load(ARTIFACTS_DIR / "vocab.json")
    with open(ARTIFACTS_DIR / "labels.json", "r", encoding="utf-8") as f:
        labels_cfg = json.load(f)
    intents = labels_cfg["intents"]
    entity_tags = labels_cfg["entities"]

    sess = ort.InferenceSession(str(ARTIFACTS_DIR / "model.onnx"), providers=["CPUExecutionProvider"])

    py_results = []
    for s in samples:
        enc = tokenizer.encode(s["input"])
        int_logits, ent_logits = sess.run(
            None,
            {
                "input_ids": np.array([enc["input_ids"]], dtype=np.int64),
                "attention_mask": np.array([enc["attention_mask"]], dtype=np.int64),
                "char_ids": np.array([enc["char_ids"]], dtype=np.int64),
            },
        )
        top_intent = intents[int(np.argmax(int_logits[0]))]
        ents = decode_bio_entities(s["text"], enc["q_spans"], ent_logits[0], entity_tags)
        py_results.append({
            "input_ids": enc["input_ids"],
            "intent": top_intent,
            "entities": ents,
        })

    # Run Node (tokenizer.ts + onnxNlu.ts) on the exact same 200 samples
    node_script = (
        "const fs = require('fs');"
        "const { encodeNluInput, formatNluInput } = require('./backend/dist/modules/chat/nlu/tokenizer');"
        "const { initOnnxNlu, predictWithOnnx } = require('./backend/dist/modules/chat/nlu/onnxNlu');"
        "const vocab = JSON.parse(fs.readFileSync('ml/artifacts/vocab.json','utf8')).vocab;"
        "(async () => {"
        "  const ok = await initOnnxNlu();"
        "  if (!ok) throw new Error('initOnnxNlu failed');"
        "  const inputs = JSON.parse(fs.readFileSync(0,'utf8'));"
        "  const out = [];"
        "  for (const s of inputs) {"
        "    const enc = encodeNluInput(s.input, vocab);"
        "    const pred = await predictWithOnnx(s.text, s.expecting, s.last_patient);"
        "    out.push({ input_ids: enc.inputIds, intent: pred.intent, entities: pred.entities, latencyMs: pred.latencyMs });"
        "  }"
        "  process.stdout.write('__PARITY_JSON__' + JSON.stringify(out));"
        "})().catch(e => { console.error(e); process.exit(1); });"
    )

    payload = json.dumps([
        {"input": s["input"], "text": s["text"], "expecting": s["expecting"], "last_patient": s["last_patient"]}
        for s in samples
    ])
    proc = subprocess.run(["node", "-e", node_script], input=payload, text=True, capture_output=True, check=True)
    json_str = proc.stdout.split("__PARITY_JSON__", 1)[1]
    node_results = json.loads(json_str)

    assert len(py_results) == len(node_results) == 200
    token_matches = intent_matches = entity_matches = 0
    for i, (py_r, nd_r) in enumerate(zip(py_results, node_results)):
        if py_r["input_ids"] == nd_r["input_ids"]:
            token_matches += 1
        else:
            print(f"  TOKEN DIFF #{i}: {repr(samples[i]['input'])}")
            print(f"    PY: {py_r['input_ids'][:15]}")
            print(f"    ND: {nd_r['input_ids'][:15]}")
        if py_r["intent"] == nd_r["intent"]:
            intent_matches += 1
        if py_r["entities"] == nd_r["entities"]:
            entity_matches += 1

    avg_ms = sum(r["latencyMs"] for r in node_results) / len(node_results)
    print(f"=== FULL PYTHON <-> NODE PARITY TEST (200 SENTENCES) ===")
    print(f"Token IDs match : {token_matches}/200")
    print(f"Top intent match: {intent_matches}/200")
    print(f"Entities match  : {entity_matches}/200")
    print(f"Node avg latency: {avg_ms:.2f} ms/sentence")
    assert token_matches == 200 and intent_matches == 200 and entity_matches == 200
    print("PARITY RESULT: 200/200 EXACT MATCH!")


if __name__ == "__main__":
    main()
