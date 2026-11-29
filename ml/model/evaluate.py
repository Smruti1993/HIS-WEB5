"""
evaluate.py

TF-IDF (word + char n-grams) + Multinomial Logistic Regression baseline
and evaluation harness for both generated test.jsonl and held-out real_style_test.csv.

Reports:
  - Intent accuracy
  - Macro F1 & Entity F1 (placeholder for NER / exact span matching)
  - UNKNOWN recall
  - Confident-wrong rate (errors where max predicted probability >= 0.75)
  - Per-intent confusion matrix
  - Failures list -> ml/artifacts/failures.json
  - Metrics summary -> ml/artifacts/metrics.json
"""

import argparse
import csv
import json
import math
import re
from collections import Counter
from pathlib import Path
import numpy as np

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
ARTIFACTS_DIR = BASE_DIR / "artifacts"
ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)


def load_jsonl(path: Path):
    rows = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def load_csv_test(path: Path):
    rows = []
    with open(path, "r", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for r in reader:
            text = (r.get("text") or "").strip()
            intent = (r.get("expected_intent") or "").strip()
            if not text or not intent:
                continue
            ctx = (r.get("context") or "expecting=none; last_patient=none").strip()
            exp_m = re.search(r"expecting=([a-z]+)", ctx)
            lp_m = re.search(r"last_patient=([^;]+)", ctx)
            expecting = exp_m.group(1) if exp_m else "none"
            last_patient = lp_m.group(1).strip() if lp_m else "none"
            inp = f"context: expecting={expecting}; last_patient={last_patient}\nquestion: {text}"
            rows.append({
                "input": inp,
                "text": text,
                "expecting": expecting,
                "last_patient": last_patient,
                "intent": intent,
                "entities": [],
            })
    return rows


def extract_features(inp: str) -> list:
    low = inp.lower().strip()
    # Separate context tokens and question tokens so expecting=... is an explicit feature
    parts = low.split("\nquestion:", 1)
    ctx_part = parts[0] if len(parts) == 2 else ""
    q_part = parts[1] if len(parts) == 2 else low

    feats = []
    exp_m = re.search(r"expecting=([a-z]+)", ctx_part)
    if exp_m:
        feats.append(f"CTX_EXP:{exp_m.group(1)}")
    lp_m = re.search(r"last_patient=([^\n;]+)", ctx_part)
    if lp_m:
        has_lp = lp_m.group(1).strip() != "none"
        feats.append(f"CTX_HAS_LP:{has_lp}")

    words = re.findall(r"[a-z0-9]+", q_part)
    feats.extend(words)
    for i in range(len(words) - 1):
        feats.append(f"{words[i]}_{words[i + 1]}")
    for w in words:
        padded = f"<{w}>"
        for n in (3, 4):
            for i in range(max(0, len(padded) - n + 1)):
                feats.append(f"c{n}:{padded[i : i + n]}")
    return feats


def build_tfidf(rows: list, min_df: int = 2):
    doc_feats = [extract_features(r["input"]) for r in rows]
    df = Counter()
    for feats in doc_feats:
        for f in set(feats):
            df[f] += 1
    filtered = [f for f, c in sorted(df.items()) if c >= min_df]
    vocab = {f: idx for idx, f in enumerate(filtered)}
    n_docs = len(rows)
    idf = np.zeros(len(vocab), dtype=np.float32)
    for f, idx in vocab.items():
        idf[idx] = math.log((1.0 + n_docs) / (1.0 + df[f])) + 1.0
    return vocab, idf


def vectorize(rows: list, vocab: dict, idf: np.ndarray) -> np.ndarray:
    mat = np.zeros((len(rows), len(vocab)), dtype=np.float32)
    for i, r in enumerate(rows):
        counts = Counter(extract_features(r["input"]))
        for f, cnt in counts.items():
            idx = vocab.get(f)
            if idx is not None:
                mat[i, idx] = (1.0 + math.log(cnt)) * idf[idx]
        norm = np.linalg.norm(mat[i])
        if norm > 0:
            mat[i] /= norm
    return mat


def softmax(logits: np.ndarray) -> np.ndarray:
    shifted = logits - np.max(logits, axis=1, keepdims=True)
    exps = np.exp(shifted)
    return exps / np.sum(exps, axis=1, keepdims=True)


def compute_metrics(y_true: list, y_pred: list, max_probs: np.ndarray, labels: list, conf_threshold: float = 0.75):
    label_to_idx = {l: i for i, l in enumerate(labels)}
    cm = np.zeros((len(labels), len(labels)), dtype=int)
    for yt, yp in zip(y_true, y_pred):
        cm[label_to_idx[yt], label_to_idx[yp]] += 1

    per_class = {}
    f1s = []
    for i, lbl in enumerate(labels):
        tp = int(cm[i, i])
        fp = int(cm[:, i].sum() - tp)
        fn = int(cm[i, :].sum() - tp)
        prec = tp / (tp + fp) if (tp + fp) > 0 else 0.0
        rec = tp / (tp + fn) if (tp + fn) > 0 else 0.0
        f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
        per_class[lbl] = {"precision": round(prec, 4), "recall": round(rec, 4), "f1": round(f1, 4)}
        if cm[i, :].sum() > 0:
            f1s.append(f1)

    acc = sum(1 for yt, yp in zip(y_true, y_pred) if yt == yp) / len(y_true)
    macro_f1 = sum(f1s) / len(f1s) if f1s else 0.0
    confident_wrong = sum(
        1 for yt, yp, p in zip(y_true, y_pred, max_probs) if yt != yp and float(p) >= conf_threshold
    )
    confident_wrong_rate = confident_wrong / len(y_true)
    return acc, macro_f1, confident_wrong_rate, per_class, cm.tolist()


def run_baseline():
    np.random.seed(42)

    train_rows = load_jsonl(DATA_DIR / "train.jsonl")
    test_rows = load_jsonl(DATA_DIR / "test.jsonl")
    real_rows = load_csv_test(DATA_DIR / "real_style_test.csv")

    labels = sorted(list({r["intent"] for r in train_rows}))
    label_to_idx = {l: i for i, l in enumerate(labels)}

    vocab, idf = build_tfidf(train_rows, min_df=2)
    X_train = vectorize(train_rows, vocab, idf)
    y_train_idx = np.array([label_to_idx[r["intent"]] for r in train_rows], dtype=np.int64)

    n_samples, n_features = X_train.shape
    n_classes = len(labels)
    Y_onehot = np.zeros((n_samples, n_classes), dtype=np.float32)
    Y_onehot[np.arange(n_samples), y_train_idx] = 1.0

    W = np.zeros((n_features, n_classes), dtype=np.float32)
    b = np.zeros((1, n_classes), dtype=np.float32)
    lr = 2.5
    reg = 1e-4

    for _epoch in range(200):
        probs = softmax(X_train @ W + b)
        diff = (probs - Y_onehot) / n_samples
        dW = X_train.T @ diff + reg * W
        db = np.sum(diff, axis=0, keepdims=True)
        W -= lr * dW
        b -= lr * db

    def eval_split(name: str, rows: list):
        X = vectorize(rows, vocab, idf)
        probs = softmax(X @ W + b)
        preds = np.argmax(probs, axis=1)
        max_probs = np.max(probs, axis=1)
        y_true = [r["intent"] for r in rows]
        y_pred = [labels[i] for i in preds]
        acc, macro_f1, cw_rate, per_class, cm = compute_metrics(y_true, y_pred, max_probs, labels)
        failures = [
            {
                "text": r["text"],
                "expecting": r["expecting"],
                "expected": yt,
                "predicted": yp,
                "confidence": round(float(mp), 4),
            }
            for r, yt, yp, mp in zip(rows, y_true, y_pred, max_probs)
            if yt != yp
        ]
        unknown_recall = per_class.get("UNKNOWN", {}).get("recall", 0.0)
        print(f"\n=== Baseline ({name}) ===")
        print(f"Samples             : {len(rows)}")
        print(f"Intent Accuracy     : {acc:.4f}")
        print(f"Macro F1            : {macro_f1:.4f}")
        print(f"Entity F1 (baseline): N/A (intent-only baseline; transformer adds BIO head)")
        print(f"UNKNOWN Recall      : {unknown_recall:.4f}")
        print(f"Confident-Wrong (>=0.75): {cw_rate:.4f}")
        print(f"Failures            : {len(failures)}")
        for fl in failures[:10]:
            print(f"  MISS ({fl['confidence']:.2f}): '{fl['text']}' [exp={fl['expecting']}] -> expected={fl['expected']} got={fl['predicted']}")
        return {
            "samples": len(rows),
            "intent_accuracy": round(acc, 4),
            "macro_f1": round(macro_f1, 4),
            "entity_f1": None,
            "unknown_recall": round(unknown_recall, 4),
            "confident_wrong_rate": round(cw_rate, 4),
            "labels": labels,
            "per_class": per_class,
            "confusion_matrix": cm,
            "failures_count": len(failures),
            "failures": failures,
        }

    test_metrics = eval_split("generated_test", test_rows)
    real_metrics = eval_split("real_style_test_csv", real_rows)

    metrics_out = {
        "baseline_tfidf_logreg": {
            "vocab_size": len(vocab),
            "generated_test": {k: v for k, v in test_metrics.items() if k != "failures"},
            "real_style_test_csv": {k: v for k, v in real_metrics.items() if k != "failures"},
        }
    }
    with open(ARTIFACTS_DIR / "metrics.json", "w", encoding="utf-8") as f:
        json.dump(metrics_out, f, indent=2)

    with open(ARTIFACTS_DIR / "failures.json", "w", encoding="utf-8") as f:
        json.dump(
            {
                "generated_test": test_metrics["failures"],
                "real_style_test_csv": real_metrics["failures"],
            },
            f,
            indent=2,
        )

    print(f"\nSaved metrics to {ARTIFACTS_DIR / 'metrics.json'}")
    print(f"Saved failures to {ARTIFACTS_DIR / 'failures.json'}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", action="store_true")
    args = parser.parse_args()
    run_baseline()
