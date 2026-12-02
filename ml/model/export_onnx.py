"""
export_onnx.py

Exports trained best_model.pt to ml/artifacts/model.onnx (static shape [1, 48])
and verifies PyTorch vs ONNXRuntime numerical parity.
"""

import hashlib
import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path
import numpy as np
import onnx
import onnxruntime as ort
import torch

from tokenizer import NluTokenizer, MAX_LEN, CHAR_BUCKETS, CHAR_SLOTS
from nlu_model import NLUTransformer

BASE_DIR = Path(__file__).resolve().parent.parent
ARTIFACTS_DIR = BASE_DIR / "artifacts"


def main():
    tokenizer = NluTokenizer.load(ARTIFACTS_DIR / "vocab.json")
    with open(ARTIFACTS_DIR / "labels.json", "r", encoding="utf-8") as f:
        labels = json.load(f)

    model = NLUTransformer(
        vocab_size=len(tokenizer.vocab),
        char_buckets=CHAR_BUCKETS,
        num_intents=len(labels["intents"]),
        num_entities=len(labels["entities"]),
        max_len=MAX_LEN,
    )
    model.load_state_dict(torch.load(ARTIFACTS_DIR / "best_model.pt", map_location="cpu"))
    model.eval()

    dummy_ids = torch.zeros((1, MAX_LEN), dtype=torch.long)
    dummy_mask = torch.ones((1, MAX_LEN), dtype=torch.long)
    dummy_chars = torch.zeros((1, MAX_LEN, CHAR_SLOTS), dtype=torch.long)

    onnx_path = ARTIFACTS_DIR / "model.onnx"
    torch.onnx.export(
        model,
        (dummy_ids, dummy_mask, dummy_chars),
        str(onnx_path),
        input_names=["input_ids", "attention_mask", "char_ids"],
        output_names=["intent_logits", "entity_logits"],
        dynamic_axes={
            "input_ids": {0: "batch"},
            "attention_mask": {0: "batch"},
            "char_ids": {0: "batch"},
            "intent_logits": {0: "batch"},
            "entity_logits": {0: "batch"},
        },
        opset_version=14,
        dynamo=False,
    )
    # Inline any external .data weights into a single self-contained model.onnx
    data_sidecar = ARTIFACTS_DIR / "model.onnx.data"
    if data_sidecar.exists():
        proto = onnx.load(str(onnx_path), load_external_data=True)
        onnx.save_model(proto, str(onnx_path), save_as_external_data=False)
        data_sidecar.unlink()
    print(f"Exported self-contained ONNX model to {onnx_path} ({onnx_path.stat().st_size / (1024*1024):.2f} MB)")

    # Parity check against ONNXRuntime
    sess = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
    sample = tokenizer.encode("context: expecting=none; last_patient=none\nquestion: show bp of ramesh sharma")
    t_ids = np.array([sample["input_ids"]], dtype=np.int64)
    t_mask = np.array([sample["attention_mask"]], dtype=np.int64)
    t_chars = np.array([sample["char_ids"]], dtype=np.int64)

    with torch.no_grad():
        pt_int, pt_ent = model(torch.from_numpy(t_ids), torch.from_numpy(t_mask), torch.from_numpy(t_chars))
    ort_int, ort_ent = sess.run(None, {"input_ids": t_ids, "attention_mask": t_mask, "char_ids": t_chars})

    max_diff = float(np.max(np.abs(pt_int.numpy() - ort_int)))
    print(f"PyTorch vs ONNX max logit diff: {max_diff:.6e}")
    assert max_diff < 1e-4, "ONNX parity check failed!"

    def sha256_file(p: Path) -> str:
        h = hashlib.sha256()
        with open(p, "rb") as f:
            for chunk in iter(lambda: f.read(65536), b""):
                h.update(chunk)
        return h.hexdigest()

    try:
        git_commit = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=str(BASE_DIR.parent), text=True
        ).strip()
    except Exception:
        git_commit = "unknown"

    metrics_path = ARTIFACTS_DIR / "metrics.json"
    metrics_data = json.loads(metrics_path.read_text(encoding="utf-8")) if metrics_path.exists() else {}

    manifest = {
        "schema_version": 1,
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "git_commit": git_commit,
        "vocab_size": len(tokenizer.vocab),
        "word_emb_rows": int(model.word_emb.weight.shape[0]),
        "num_intents": len(labels["intents"]),
        "num_entities": len(labels["entities"]),
        "sha256": {
            "model.onnx": sha256_file(ARTIFACTS_DIR / "model.onnx"),
            "vocab.json": sha256_file(ARTIFACTS_DIR / "vocab.json"),
            "labels.json": sha256_file(ARTIFACTS_DIR / "labels.json"),
        },
        "metrics": metrics_data,
    }
    manifest_path = ARTIFACTS_DIR / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"Wrote bundle manifest to {manifest_path}")


if __name__ == "__main__":
    main()

