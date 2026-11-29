"""
train.py

Trains the NLUTransformer on ml/data/train.jsonl + val.jsonl with:
  - AdamW, lr=5e-4, dual-head CrossEntropyLoss (0.7 intent + 0.3 entity)
  - Early stopping on validation loss (patience=5)
  - Fixed random seed (42)
  - Evaluates test.jsonl and real_style_test.csv for intent acc, entity F1,
    UNKNOWN recall, and confident-wrong rate.
"""

import csv
import json
import random
import re
from pathlib import Path
import numpy as np
import torch
import torch.nn as nn
from torch.utils.data import Dataset, DataLoader

from tokenizer import NluTokenizer, MAX_LEN, CHAR_BUCKETS
from nlu_model import NLUTransformer

SEED = 42
random.seed(SEED)
np.random.seed(SEED)
torch.manual_seed(SEED)

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
ARTIFACTS_DIR = BASE_DIR / "artifacts"
ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)

ENTITY_TAGS = [
    "O",
    "B-PATIENT", "I-PATIENT",
    "B-DOCTOR", "I-DOCTOR",
    "B-DEPARTMENT", "I-DEPARTMENT",
    "B-DATE", "I-DATE",
    "B-TIME", "I-TIME",
]
TAG_TO_ID = {t: i for i, t in enumerate(ENTITY_TAGS)}


def load_jsonl(path: Path):
    with open(path, "r", encoding="utf-8") as f:
        return [json.loads(l) for l in f if l.strip()]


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
                            entities.append({"label": lbl, "text": text[idx : idx + len(val)], "start": idx, "end": idx + len(val)})
            rows.append({
                "input": f"context: expecting={expecting}; last_patient={last_patient}\nquestion: {text}",
                "text": text,
                "intent": intent,
                "entities": entities,
            })
    return rows


def align_bio_tags(q_spans: list, entities: list) -> list:
    tags = [-100] * MAX_LEN  # -100 ignored in CrossEntropyLoss (for PAD/CLS/context)
    for idx, sp in enumerate(q_spans):
        if sp is not None:
            tags[idx] = TAG_TO_ID["O"]

    for ent in entities:
        e_start, e_end, label = ent["start"], ent["end"], ent["label"]
        started = False
        for idx, sp in enumerate(q_spans):
            if sp is None:
                continue
            t_start, t_end = sp
            if t_end > e_start and t_start < e_end:
                prefix = "I-" if started else "B-"
                tags[idx] = TAG_TO_ID.get(f"{prefix}{label}", TAG_TO_ID["O"])
                started = True
    return tags


class NLUDataset(Dataset):
    def __init__(self, rows: list, tokenizer: NluTokenizer, intent_to_id: dict):
        self.samples = []
        for r in rows:
            enc = tokenizer.encode(r["input"])
            ent_tags = align_bio_tags(enc["q_spans"], r.get("entities", []))
            self.samples.append({
                "input_ids": torch.tensor(enc["input_ids"], dtype=torch.long),
                "attention_mask": torch.tensor(enc["attention_mask"], dtype=torch.long),
                "char_ids": torch.tensor(enc["char_ids"], dtype=torch.long),
                "intent_id": torch.tensor(intent_to_id[r["intent"]], dtype=torch.long),
                "entity_tags": torch.tensor(ent_tags, dtype=torch.long),
            })

    def __len__(self):
        return len(self.samples)

    def __getitem__(self, idx):
        return self.samples[idx]


def evaluate_model(model, loader, intents: list, device):
    model.eval()
    all_int_true, all_int_pred, all_int_prob = [], [], []
    ent_tp = ent_fp = ent_fn = 0

    with torch.no_grad():
        for batch in loader:
            input_ids = batch["input_ids"].to(device)
            attention_mask = batch["attention_mask"].to(device)
            char_ids = batch["char_ids"].to(device)
            intent_id = batch["intent_id"].to(device)
            entity_tags = batch["entity_tags"].to(device)

            int_logits, ent_logits = model(input_ids, attention_mask, char_ids)
            probs = torch.softmax(int_logits, dim=-1)
            max_p, preds = probs.max(dim=-1)

            all_int_true.extend(intent_id.cpu().tolist())
            all_int_pred.extend(preds.cpu().tolist())
            all_int_prob.extend(max_p.cpu().tolist())

            ent_preds = ent_logits.argmax(dim=-1)
            mask = entity_tags != -100
            for yt, yp in zip(entity_tags[mask].cpu().tolist(), ent_preds[mask].cpu().tolist()):
                if yt != 0 and yp == yt:
                    ent_tp += 1
                elif yp != 0 and yp != yt:
                    ent_fp += 1
                elif yt != 0 and yp != yt:
                    ent_fn += 1

    acc = sum(1 for yt, yp in zip(all_int_true, all_int_pred) if yt == yp) / len(all_int_true)
    unk_idx = intents.index("UNKNOWN")
    unk_true = [i for i, y in enumerate(all_int_true) if y == unk_idx]
    unk_recall = sum(1 for i in unk_true if all_int_pred[i] == unk_idx) / max(1, len(unk_true))
    cw_rate = sum(1 for yt, yp, p in zip(all_int_true, all_int_pred, all_int_prob) if yt != yp and p >= 0.75) / len(all_int_true)
    prec = ent_tp / max(1, ent_tp + ent_fp)
    rec = ent_tp / max(1, ent_tp + ent_fn)
    ent_f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
    return {"intent_accuracy": acc, "entity_f1": ent_f1, "unknown_recall": unk_recall, "confident_wrong_rate": cw_rate}


def main():
    train_rows = load_jsonl(DATA_DIR / "train.jsonl")
    val_rows = load_jsonl(DATA_DIR / "val.jsonl")
    test_rows = load_jsonl(DATA_DIR / "test.jsonl")
    real_rows = load_csv_test(DATA_DIR / "real_style_test.csv")

    intents = sorted(list({r["intent"] for r in train_rows}))
    intent_to_id = {l: i for i, l in enumerate(intents)}

    tokenizer = NluTokenizer.build_from_texts([r["input"] for r in train_rows])
    tokenizer.save(ARTIFACTS_DIR / "vocab.json")
    with open(ARTIFACTS_DIR / "labels.json", "w", encoding="utf-8") as f:
        json.dump({"intents": intents, "entities": ENTITY_TAGS}, f, indent=2)

    train_ds = NLUDataset(train_rows, tokenizer, intent_to_id)
    val_ds = NLUDataset(val_rows, tokenizer, intent_to_id)
    test_ds = NLUDataset(test_rows, tokenizer, intent_to_id)
    real_ds = NLUDataset(real_rows, tokenizer, intent_to_id)

    train_loader = DataLoader(train_ds, batch_size=64, shuffle=True)
    val_loader = DataLoader(val_ds, batch_size=64)
    test_loader = DataLoader(test_ds, batch_size=64)
    real_loader = DataLoader(real_ds, batch_size=64)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    model = NLUTransformer(
        vocab_size=len(tokenizer.vocab),
        char_buckets=CHAR_BUCKETS,
        num_intents=len(intents),
        num_entities=len(ENTITY_TAGS),
        max_len=MAX_LEN,
    ).to(device)

    optimizer = torch.optim.AdamW(model.parameters(), lr=5e-4, weight_decay=0.01)
    int_loss_fn = nn.CrossEntropyLoss()
    ent_loss_fn = nn.CrossEntropyLoss(ignore_index=-100)

    best_val_loss = float("inf")
    patience = 5
    no_improve = 0

    for epoch in range(1, 41):
        model.train()
        total_loss = 0.0
        for batch in train_loader:
            optimizer.zero_grad()
            int_logits, ent_logits = model(
                batch["input_ids"].to(device),
                batch["attention_mask"].to(device),
                batch["char_ids"].to(device),
            )
            l_int = int_loss_fn(int_logits, batch["intent_id"].to(device))
            l_ent = ent_loss_fn(ent_logits.view(-1, len(ENTITY_TAGS)), batch["entity_tags"].to(device).view(-1))
            loss = 0.7 * l_int + 0.3 * l_ent
            loss.backward()
            optimizer.step()
            total_loss += loss.item()

        model.eval()
        val_loss = 0.0
        with torch.no_grad():
            for batch in val_loader:
                int_logits, ent_logits = model(
                    batch["input_ids"].to(device),
                    batch["attention_mask"].to(device),
                    batch["char_ids"].to(device),
                )
                l_int = int_loss_fn(int_logits, batch["intent_id"].to(device))
                l_ent = ent_loss_fn(ent_logits.view(-1, len(ENTITY_TAGS)), batch["entity_tags"].to(device).view(-1))
                val_loss += (0.7 * l_int + 0.3 * l_ent).item()

        val_metrics = evaluate_model(model, val_loader, intents, device)
        print(
            f"Epoch {epoch:02d} | train_loss={total_loss/len(train_loader):.4f} | "
            f"val_loss={val_loss/len(val_loader):.4f} | val_acc={val_metrics['intent_accuracy']:.4f} | "
            f"val_ent_f1={val_metrics['entity_f1']:.4f}"
        )

        if val_loss < best_val_loss:
            best_val_loss = val_loss
            no_improve = 0
            torch.save(model.state_dict(), ARTIFACTS_DIR / "best_model.pt")
        else:
            no_improve += 1
            if no_improve >= patience:
                print(f"Early stopping at epoch {epoch}")
                break

    model.load_state_dict(torch.load(ARTIFACTS_DIR / "best_model.pt", map_location=device))
    test_m = evaluate_model(model, test_loader, intents, device)
    real_m = evaluate_model(model, real_loader, intents, device)
    print("\n=== TEST RESULTS ===")
    print("generated_test     :", {k: round(v, 4) for k, v in test_m.items()})
    print("real_style_test_csv:", {k: round(v, 4) for k, v in real_m.items()})


if __name__ == "__main__":
    main()

