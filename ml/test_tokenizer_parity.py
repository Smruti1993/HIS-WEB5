"""
test_tokenizer_parity.py

Verifies 100% bit-for-bit parity between Python (ml/model/tokenizer.py)
and TypeScript (backend/src/modules/chat/nlu/tokenizer.ts) on 200 test sentences:
  - input_ids
  - attention_mask
  - char_ids (FNV-1a 32-bit hashes)
"""

import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "model"))
from tokenizer import NluTokenizer  # noqa: E402

BASE_DIR = Path(__file__).resolve().parent
DATA_PATH = BASE_DIR / "data" / "test.jsonl"


def main():
    with open(DATA_PATH, "r", encoding="utf-8") as f:
        rows = [json.loads(l) for l in f if l.strip()][:200]

    # Build a sample vocab from train.jsonl (or use test rows for parity)
    with open(BASE_DIR / "data" / "train.jsonl", "r", encoding="utf-8") as f:
        train_rows = [json.loads(l) for l in f if l.strip()]

    tok = NluTokenizer.build_from_texts([r["input"] for r in train_rows])
    py_encoded = [tok.encode(r["input"]) for r in rows]

    # Run Node on compiled backend/dist/modules/chat/nlu/tokenizer.js
    payload = json.dumps({"vocab": tok.vocab, "inputs": [r["input"] for r in rows]})
    node_script = (
        "const fs = require('fs');"
        "const { encodeNluInput } = require('./backend/dist/modules/chat/nlu/tokenizer');"
        "const data = JSON.parse(fs.readFileSync(0, 'utf8'));"
        "const out = data.inputs.map(inp => encodeNluInput(inp, data.vocab));"
        "process.stdout.write(JSON.stringify(out));"
    )
    proc = subprocess.run(
        ["node", "-e", node_script],
        input=payload,
        text=True,
        capture_output=True,
        check=True,
    )
    ts_encoded = json.loads(proc.stdout)

    assert len(py_encoded) == len(ts_encoded) == 200
    for i, (py_e, ts_e) in enumerate(zip(py_encoded, ts_encoded)):
        assert py_e["input_ids"] == ts_e["inputIds"], f"input_ids mismatch at {i}: {rows[i]['input']}"
        assert py_e["attention_mask"] == ts_e["attentionMask"], f"attention_mask mismatch at {i}"
        assert py_e["char_ids"] == ts_e["charIds"], f"char_ids mismatch at {i}: {rows[i]['input']}"

    print("PARITY TEST PASSED: 200/200 sentences produced identical input_ids, attention_mask, and FNV-1a char_ids!")


if __name__ == "__main__":
    main()

