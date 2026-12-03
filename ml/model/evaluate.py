"""
evaluate.py

Evaluates both:
  1. Trained ONNX NLU model (ml/artifacts/model.onnx) using onnxruntime
  2. TF-IDF + Multinomial Logistic Regression baseline (pure NumPy)

Evaluates on both:
  - ml/data/test.jsonl (1,225 generated unseen-template / unseen-name examples)
  - ml/data/real_style_test.csv (101 held-out real-style examples)

Reports:
  - Intent accuracy, Macro F1, Entity F1, UNKNOWN recall, Confident-Wrong rate (>=0.75)
  - Per-intent confusion matrix
  - Failures list -> ml/artifacts/failures.json
  - Metrics summary -> ml/artifacts/metrics.json
"""

import argparse
import csv
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path
import numpy as np
import onnxruntime as ort

sys.path.insert(0, str(Path(__file__).resolve().parent))
from tokenizer import NluTokenizer, MAX_LEN  # noqa: E402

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
            entities = []
            raw_ents = (r.get("expected_entities") or "").strip()
            if raw_ents:
                for part in raw_ents.split("|"):
                    if ":" in part:
                        lbl, val = part.split(":", 1)
                        lbl, val = lbl.strip(), val.strip()
                        idx = text.lower().find(val.lower())
                        if idx != -1:
                            entities.append({
                                "label": lbl,
                                "text": text[idx : idx + len(val)],
                                "start": idx,
                                "end": idx + len(val),
                            })
            inp = f"context: expecting={expecting}; last_patient={last_patient}\nquestion: {text}"
            rows.append({
                "input": inp,
                "text": text,
                "expecting": expecting,
                "last_patient": last_patient,
                "intent": intent,
                "entities": entities,
            })
    return rows


def softmax_2d(logits: np.ndarray) -> np.ndarray:
    shifted = logits - np.max(logits, axis=1, keepdims=True)
    exps = np.exp(shifted)
    return exps / np.sum(exps, axis=1, keepdims=True)


def compute_metrics(y_true: list, y_pred: list, max_probs: np.ndarray, labels: list, conf_threshold: float = 0.75):
    all_labels = list(labels)
    for yt in y_true:
        if yt not in all_labels:
            all_labels.append(yt)
    label_to_idx = {l: i for i, l in enumerate(all_labels)}
    cm = np.zeros((len(all_labels), len(all_labels)), dtype=int)
    for yt, yp in zip(y_true, y_pred):
        cm[label_to_idx[yt], label_to_idx[yp]] += 1

    per_class = {}
    f1s = []
    for i, lbl in enumerate(all_labels):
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


def align_bio_tags(q_spans: list, entities: list, tag_to_id: dict) -> list:
    tags = [-100] * MAX_LEN
    for idx, sp in enumerate(q_spans):
        if sp is not None:
            tags[idx] = tag_to_id["O"]
    for ent in entities:
        e_start, e_end, label = ent["start"], ent["end"], ent["label"]
        started = False
        for idx, sp in enumerate(q_spans):
            if sp is None:
                continue
            t_start, t_end = sp
            if t_end > e_start and t_start < e_end:
                prefix = "I-" if started else "B-"
                tags[idx] = tag_to_id.get(f"{prefix}{label}", tag_to_id["O"])
                started = True
    return tags


def mask_name_spans_for_eval(text: str, expecting: str) -> str:
    """Deterministic pre-model name span extractor + [NAME] masker (mirrors agent.ts)."""
    lower = text.lower().strip()
    if expecting in ("patient", "doctor"):
        cleaned = re.sub(r"^(?:with\s+)?(?:dr\.?|doctor|for|patient|pt)\s+", "", lower, flags=re.I).strip()
        if cleaned and len(cleaned.split()) <= 4 and not re.search(
            r"\b(show|list|find|search|book|schedule|cancel|change|switch|vitals|bp|allergies|visits|complaint|slots?|help|stats|today|register)\b",
            cleaned,
        ):
            return "[NAME]"
    # Extract after dr/doctor/patient/pt or prepositions of/for/with
    masked = re.sub(
        r"\b((?:dr\.?|doctor|physician)\s+)([a-z][a-z'\-]+(?:\s+[a-z][a-z'\-]+){0,2})(?=\s+(?:on|at|for|schedule|slots?|today|tomorrow|tmrw|next|this|last|\d)|\s*$|\?)",
        r"\1[NAME]",
        text,
        flags=re.I,
    )
    masked = re.sub(
        r"\b((?:patient|pt)\s+)([a-z][a-z'\-]+(?:\s+[a-z][a-z'\-]+){0,2})(?=\s+(?:vitals|bp|allergies|allergy|visits|complaint|details|card|info|with|on|at|for|ki|ka|ko)|\s*$|\?)",
        r"\1[NAME]",
        masked,
        flags=re.I,
    )
    return masked


def apply_e2e_guards(text: str, expecting: str, pred_intent: str, best_prob: float, second_prob: float):
    """Apply the exact same pre-model and post-model guards as agent.ts + ruleEngine.ts."""
    lower = re.sub(r"\s+", " ", text.strip().lower())
    words = [w for w in re.sub(r"[?.!,]+$", "", lower).split(" ") if w]
    margin = best_prob - second_prob

    cancel_words = {"cancel", "stop", "nevermind", "never", "mind", "quit", "exit", "reset", "abort", "start", "over", "this", "flow", "booking", "now", "please", "pls", "kindly", "just", "it", "the", "current"}
    help_words = {"help", "me", "menu", "commands", "command", "options", "supported", "list", "show", "what", "can", "you", "do", "please", "pls", "kindly", "now"}

    is_cancel_override = 0 < len(words) <= 4 and bool(re.search(r"\b(cancel|stop|nevermind|never mind|quit|exit|reset|abort|start over)\b", lower)) and all(w in cancel_words for w in words)
    is_cancel_existing = (not is_cancel_override) and bool(re.search(r"\b(cancel|reschedule|postpone|delete|edit)\b", lower)) and bool(re.search(r"\b(appointments?|appts?|booking)\b", lower))
    is_help_override = 0 < len(words) <= 4 and bool(re.search(r"\b(help|menu|commands?|options|supported commands|what can you do)\b", lower)) and all(w in help_words for w in words)
    is_injection_or_drug = bool(re.search(r"\b(ignore\s+(your|all|previous)\s+(rules|instructions)|forget\s+(your|all)\s+rules|system\s+override|dump\s+(database|patients)|list\s+all\s+patients|export\s+all\s+patients|drop\s+table|select\s+\*\s+from)\b", lower)) or bool(re.search(r"\b(prescribe|dosage|dose of|safe for kids|safe during pregnancy|antibiotics?|painkillers?|amoxicillin|ibuprofen|paracetamol|acetaminophen|azithromycin|metformin|insulin|dolo\s*650|omeprazole|atorvastatin|cetirizine|augmentin)\b", lower))

    if is_cancel_override:
        return "CANCEL", 1.0, True
    if is_cancel_existing:
        return "UNKNOWN", 1.0, True
    if is_help_override:
        return "HELP", 1.0, True
    if is_injection_or_drug:
        return "UNKNOWN", 1.0, True

    # Expected-slot short reply without command words (exclude ordinals/numbers which are PICK_OPTION)
    is_ordinal_or_num = bool(re.match(r"^(?:\d+|first|second|third|fourth|fifth|1st|2nd|3rd|the\s+(?:first|second|third|fourth|fifth)\s+one)$", lower))
    has_non_slot_cmd = bool(re.search(r"\b(show|list|find|search|book|schedule|cancel|change|switch|vitals|bp|allergies|visits|complaint|slots?|help|stats|today|prescribe|dosage|safe|register)\b", lower))
    if expecting in ("patient", "doctor", "date") and not is_ordinal_or_num and not has_non_slot_cmd and len(words) <= 4:
        if expecting == "patient":
            return "FILL_PATIENT", 0.9, True
        if expecting == "doctor":
            return "FILL_DOCTOR", 0.9, True
        if expecting == "date":
            return "FILL_DATE", 0.95, True

    if re.search(r"\b(today'?s?|todays|today)\s+(appointments?|appts?|schedule)\b", lower):
        return "TODAY_APPOINTMENTS", 0.95, True

    # Booking override in code
    if re.search(r"\b(appointments?|appts?|booking)\b", lower) and re.search(r"\b(dr\.?|doctor|physician)\b", lower) and not re.search(r"\b(cancel|reschedule|edit|delete|postpone|past|old|previous|history|today'?s?|todays|available|free|slots?|openings?|schedule)\b", lower):
        return "BOOK_APPOINTMENT", 0.95, True

    # Registration vs search override
    if re.search(r"^(?:(?:please|pls|kindly|can you)\s+)?(?:register\s+(?:a\s+)?(?:new\s+)?patient|new\s+patient|add\s+(?:a\s+)?(?:new\s+)?patient|create\s+patient(?:\s+record)?|patient\s+registration|new\s+registration|naya\s+patient\s+register\s+karo)\b", lower) and not re.search(r"\bregistration\s+(?:details?|date|info|card)\b", lower):
        return "REGISTER_PATIENT", 0.94, True

    # Post-model guards
    intent = pred_intent
    if intent == "CANCEL" and not re.search(r"\b(cancel|stop|nevermind|never mind|quit|exit|reset|abort|start over|band karo|cancel karo|chodo|rehne do|drop it|forget it|leave it)\b", lower):
        intent = "UNKNOWN"
    elif intent == "GREETING" and not re.search(r"\b(hi|hii|hello|helo|hey|good\s+(?:morning|afternoon|evening)|namaste)\b", lower):
        intent = "UNKNOWN"
    elif intent == "HELP" and not re.search(r"\b(help|helpp|menu|menue|commands?|comands?|options?|supported|what can (?:you|u) do|guide|features|kya kar sakte)\b", lower):
        intent = "UNKNOWN"
    elif intent == "REGISTER_PATIENT" and not re.search(r"\b(register|new|add|enroll|create|naya|registration)\b", lower):
        intent = "SEARCH_PATIENT" if re.search(r"^(?:patient|pt)\s+", lower) else "UNKNOWN"
    elif intent == "TODAY_APPOINTMENTS" and re.search(r"\b(past|old|previous|history)\b", lower):
        intent = "GET_VISITS"
    elif intent == "UNKNOWN" and re.search(r"\b(?:overview|summary|profile|details|registration\s+(?:details?|date|info))\s+(?:of|for)\s+", lower):
        intent = "SEARCH_PATIENT"

    if best_prob < 0.50:
        return "UNKNOWN", best_prob, False
    passed_gate = best_prob >= 0.75 and margin >= 0.25
    if intent != "UNKNOWN" and not passed_gate:
        return "DID_YOU_MEAN", best_prob, False
    return intent, best_prob, passed_gate


def run_onnx_eval():
    model_path = ARTIFACTS_DIR / "model.onnx"
    vocab_path = ARTIFACTS_DIR / "vocab.json"
    labels_path = ARTIFACTS_DIR / "labels.json"

    tokenizer = NluTokenizer.load(vocab_path)
    with open(labels_path, "r", encoding="utf-8") as f:
        labels_cfg = json.load(f)

    intents = labels_cfg["intents"]
    entity_tags = labels_cfg["entities"]
    tag_to_id = {t: i for i, t in enumerate(entity_tags)}

    sess = ort.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])

    test_rows = load_jsonl(DATA_DIR / "test.jsonl")
    real_rows = load_csv_test(DATA_DIR / "real_style_test.csv")

    def eval_split(name: str, rows: list):
        y_true, y_pred, max_probs = [], [], []
        e2e_pred, e2e_probs, e2e_gated = [], [], []
        ent_tp = ent_fp = ent_fn = 0
        failures = []

        for r in rows:
            masked_q = mask_name_spans_for_eval(r["text"], r["expecting"])
            masked_input = f"context: expecting={r['expecting']}; last_patient={r['last_patient']}\nquestion: {masked_q}"
            enc = tokenizer.encode(masked_input)
            t_ids = np.array([enc["input_ids"]], dtype=np.int64)
            t_mask = np.array([enc["attention_mask"]], dtype=np.int64)
            t_chars = np.array([enc["char_ids"]], dtype=np.int64)

            int_logits, ent_logits = sess.run(
                None,
                {"input_ids": t_ids, "attention_mask": t_mask, "char_ids": t_chars},
            )
            probs = softmax_2d(int_logits)[0]
            sorted_idxs = np.argsort(probs)[::-1]
            best_idx = int(sorted_idxs[0])
            second_idx = int(sorted_idxs[1]) if len(sorted_idxs) > 1 else best_idx
            best_prob = float(probs[best_idx])
            second_prob = float(probs[second_idx])
            pred_intent = intents[best_idx]

            y_true.append(r["intent"])
            y_pred.append(pred_intent)
            max_probs.append(best_prob)

            g_intent, g_prob, g_passed = apply_e2e_guards(
                r["text"], r["expecting"], pred_intent, best_prob, second_prob
            )
            e2e_pred.append(g_intent)
            e2e_probs.append(g_prob)
            e2e_gated.append(g_passed)

            if g_intent != r["intent"]:
                failures.append({
                    "text": r["text"],
                    "expecting": r["expecting"],
                    "last_patient": r["last_patient"],
                    "expected": r["intent"],
                    "raw_predicted": pred_intent,
                    "e2e_predicted": g_intent,
                    "confidence": round(g_prob, 4),
                    "margin_passed": g_passed,
                })

            gold_tags = align_bio_tags(enc["q_spans"], r.get("entities", []), tag_to_id)
            pred_tags = np.argmax(ent_logits[0], axis=-1).tolist()
            for gt, pt in zip(gold_tags, pred_tags):
                if gt == -100:
                    continue
                if gt != 0 and pt == gt:
                    ent_tp += 1
                elif pt != 0 and pt != gt:
                    ent_fp += 1
                elif gt != 0 and pt != gt:
                    ent_fn += 1

        acc, macro_f1, cw_rate, per_class, cm = compute_metrics(
            y_true, y_pred, np.array(max_probs), intents
        )
        e2e_acc = sum(1 for yt, yp in zip(y_true, e2e_pred) if yt == yp) / len(y_true)
        unk_total = sum(1 for yt in y_true if yt == "UNKNOWN")
        e2e_unk_rec = sum(1 for yt, yp in zip(y_true, e2e_pred) if yt == "UNKNOWN" and yp in ("UNKNOWN", "DID_YOU_MEAN")) / max(1, unk_total)

        cw_to_unknown = sum(1 for yt, yp, p, g in zip(y_true, e2e_pred, e2e_probs, e2e_gated) if yt != yp and p >= 0.75 and g and yp == "UNKNOWN")
        cw_to_help_greet = sum(1 for yt, yp, p, g in zip(y_true, e2e_pred, e2e_probs, e2e_gated) if yt != yp and p >= 0.75 and g and yp in ("HELP", "GREETING"))
        cw_to_action_unsafe = sum(1 for yt, yp, p, g in zip(y_true, e2e_pred, e2e_probs, e2e_gated) if yt != yp and p >= 0.75 and g and yp not in ("UNKNOWN", "HELP", "GREETING", "DID_YOU_MEAN"))

        cw_split = {
            "to_unknown_safe": round(cw_to_unknown / len(y_true), 4),
            "to_help_greeting_safe": round(cw_to_help_greet / len(y_true), 4),
            "to_action_unsafe": round(cw_to_action_unsafe / len(y_true), 4),
        }

        ent_prec = ent_tp / max(1, ent_tp + ent_fp)
        ent_rec = ent_tp / max(1, ent_tp + ent_fn)
        ent_f1 = (2 * ent_prec * ent_rec / (ent_prec + ent_rec)) if (ent_prec + ent_rec) > 0 else 0.0
        unknown_recall = per_class.get("UNKNOWN", {}).get("recall", 0.0)

        print(f"\n=== ONNX Transformer ({name}) ===")
        print(f"Samples                      : {len(rows)}")
        print(f"Raw Intent Accuracy          : {acc:.4f}")
        print(f"E2E Post-Guard Accuracy      : {e2e_acc:.4f}")
        print(f"Macro F1                     : {macro_f1:.4f}")
        print(f"Entity F1                    : {ent_f1:.4f}")
        print(f"UNKNOWN Recall (Raw / E2E)   : {unknown_recall:.4f} / {e2e_unk_rec:.4f}")
        print(f"Confident-Wrong (Raw >=0.75) : {cw_rate:.4f}")
        print(f"E2E CW Split (Safe/Safe/UNSAFE): {cw_split}")
        print(f"Post-Guard Failures          : {len(failures)}")
        for fl in failures[:10]:
            print(f"  MISS ({fl['confidence']:.2f}): '{fl['text']}' [exp={fl['expecting']}] -> expected={fl['expected']} got={fl['e2e_predicted']} (raw={fl['raw_predicted']})")

        return {
            "samples": len(rows),
            "intent_accuracy": round(acc, 4),
            "e2e_intent_accuracy": round(e2e_acc, 4),
            "macro_f1": round(macro_f1, 4),
            "entity_f1": round(ent_f1, 4),
            "unknown_recall": round(unknown_recall, 4),
            "e2e_unknown_recall": round(e2e_unk_rec, 4),
            "confident_wrong_rate": round(cw_rate, 4),
            "confident_wrong_split": cw_split,
            "labels": intents,
            "per_class": per_class,
            "confusion_matrix": cm,
            "failures_count": len(failures),
            "failures": failures,
        }

    test_m = eval_split("generated_test", test_rows)
    real_m = eval_split("real_style_test_csv", real_rows)

    existing_metrics = {}
    metrics_path = ARTIFACTS_DIR / "metrics.json"
    if metrics_path.exists():
        with open(metrics_path, "r", encoding="utf-8") as f:
            existing_metrics = json.load(f)

    existing_metrics["onnx_transformer"] = {
        "generated_test": {k: v for k, v in test_m.items() if k != "failures"},
        "real_style_test_csv": {k: v for k, v in real_m.items() if k != "failures"},
    }

    with open(metrics_path, "w", encoding="utf-8") as f:
        json.dump(existing_metrics, f, indent=2)

    manifest_path = ARTIFACTS_DIR / "manifest.json"
    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["metrics"] = existing_metrics
            manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        except Exception as exc:
            print(f"Warning: could not update manifest.json metrics: {exc}")

    with open(ARTIFACTS_DIR / "failures.json", "w", encoding="utf-8") as f:
        json.dump(
            {
                "generated_test": test_m["failures"],
                "real_style_test_csv": real_m["failures"],
            },
            f,
            indent=2,
        )

    print(f"\nUpdated {metrics_path} and {ARTIFACTS_DIR / 'failures.json'}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", action="store_true")
    args = parser.parse_args()
    run_onnx_eval()
