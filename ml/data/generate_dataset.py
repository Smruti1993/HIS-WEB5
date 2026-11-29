"""
generate_dataset.py

Generates 10,000+ synthetic NLU examples (80/10/10 template-level split,
unseen test names, zero real patient data).

Input format:
  "context: expecting=<none|patient|doctor|date|slot|confirm>; last_patient=<name|none>\nquestion: <text>"

Also merges `staff_sentences_template.csv` (if populated beyond header/examples)
into `train.jsonl`, while keeping `real_style_test.csv` strictly held out.
"""

import argparse
import csv
import json
import random
import re
from collections import Counter
from pathlib import Path

SEED = 42
random.seed(SEED)

BASE_DIR = Path(__file__).resolve().parent
TEMPLATES_DIR = BASE_DIR / "templates"

DATES = ["today", "tomorrow", "tmrw", "next monday", "next friday", "26 Nov", "26/11", "01 Dec 2026"]
TIMES = ["9am", "10am", "10:30am", "11:00", "2pm", "4:30pm", "14:30", "16:00", "18:30"]
POLITE_PREFIXES = ["", "", "", "please ", "can you ", "kindly ", "pls "]
POLITE_SUFFIXES = ["", "", "", " please", "?", " now", " pls"]

INTENT_LIST = [
    "SEARCH_PATIENT",
    "GET_VITALS",
    "GET_ALLERGIES",
    "GET_VISITS",
    "GET_CHIEF_COMPLAINT",
    "BOOK_APPOINTMENT",
    "LIST_DOCTORS",
    "AVAILABLE_SLOTS",
    "TODAY_APPOINTMENTS",
    "DASHBOARD_STATS",
    "FILL_PATIENT",
    "FILL_DOCTOR",
    "FILL_DATE",
    "PICK_OPTION",
    "CHANGE_DETAIL",
    "CANCEL",
    "GREETING",
    "HELP",
    "UNKNOWN",
]


def load_json(path: Path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def format_model_input(text: str, expecting: str = "none", last_patient: str = "none") -> str:
    return f"context: expecting={expecting}; last_patient={last_patient}\nquestion: {text}"


def inject_typo(word: str) -> str:
    if len(word) < 4:
        return word
    op = random.choice(["drop", "swap"])
    idx = random.randint(1, len(word) - 2)
    if op == "drop":
        return word[:idx] + word[idx + 1 :]
    chars = list(word)
    chars[idx], chars[idx + 1] = chars[idx + 1], chars[idx]
    return "".join(chars)


def random_casing(text: str) -> str:
    r = random.random()
    if r < 0.70:
        return text.lower()
    if r < 0.85:
        return text
    if r < 0.95:
        return text.title()
    return text.upper()


def apply_synonyms(text: str, synonyms: dict) -> str:
    if random.random() < 0.35:
        for key, choices in synonyms.items():
            pattern = re.compile(rf"(?<!\{{)\b{re.escape(key)}\b(?!\}})", re.IGNORECASE)
            if pattern.search(text):
                text = pattern.sub(random.choice(choices), text, count=1)
                break
    return text


def pick_fake_name(pool: dict, use_test_pool: bool) -> str:
    first_names = pool["test_first_names"] if use_test_pool else pool["train_first_names"]
    last_names = pool["test_last_names"] if use_test_pool else pool["train_last_names"]
    initials = pool["test_initials"] if use_test_pool else pool["train_initials"]
    if random.random() < 0.15:
        return random.choice(initials)
    if random.random() < 0.35:
        return random.choice(first_names)
    return f"{random.choice(first_names)} {random.choice(last_names)}"


def fill_template(
    template: str,
    pool: dict,
    departments: list,
    use_test_pool: bool,
    synonyms: dict,
    expecting: str = "none",
    last_patient: str = "none",
):
    slot_values = {}
    if "{PATIENT}" in template:
        slot_values["PATIENT"] = pick_fake_name(pool, use_test_pool)
    if "{DOCTOR}" in template:
        slot_values["DOCTOR"] = pick_fake_name(pool, use_test_pool)
    if "{DEPARTMENT}" in template:
        slot_values["DEPARTMENT"] = random.choice(departments)
    if "{DATE}" in template:
        slot_values["DATE"] = random.choice(DATES)
    if "{TIME}" in template:
        slot_values["TIME"] = random.choice(TIMES)

    text = apply_synonyms(template, synonyms)

    # Dropped-word / SMS / polite augmentation
    if not template.startswith(("hi", "hello", "hey", "1", "2", "3", "4", "5")):
        prefix = random.choice(POLITE_PREFIXES)
        suffix = random.choice(POLITE_SUFFIXES)
        text = f"{prefix}{text}{suffix}".strip()

    if random.random() < 0.15:
        words = text.split(" ")
        non_slot_idxs = [i for i, w in enumerate(words) if "{" not in w and "}" not in w and len(w) >= 4]
        if non_slot_idxs:
            ti = random.choice(non_slot_idxs)
            words[ti] = inject_typo(words[ti])
        text = " ".join(words)

    entities = []
    out = ""
    i = 0
    while i < len(text):
        matched = False
        for slot_name, val in slot_values.items():
            token = f"{{{slot_name}}}"
            if text.startswith(token, i):
                start = len(out)
                out += val
                end = len(out)
                entities.append({"label": slot_name, "text": val, "start": start, "end": end})
                i += len(token)
                matched = True
                break
        if not matched:
            out += text[i]
            i += 1

    out = random_casing(out)
    for ent in entities:
        ent["text"] = out[ent["start"] : ent["end"]]

    return {
        "input": format_model_input(out, expecting=expecting, last_patient=last_patient),
        "text": out,
        "expecting": expecting,
        "last_patient": last_patient,
        "entities": entities,
    }


def generate_context_dependent_examples(pool: dict, use_test_pool: bool) -> list:
    """Same surface text with different context giving different labels."""
    rows = []
    name = pick_fake_name(pool, use_test_pool)
    name_casings = random_casing(name)

    # 1. Same name string: expecting=patient -> FILL_PATIENT; expecting=doctor -> FILL_DOCTOR; expecting=none -> UNKNOWN/SEARCH
    rows.append({
        "input": format_model_input(name_casings, expecting="patient", last_patient="none"),
        "text": name_casings,
        "expecting": "patient",
        "last_patient": "none",
        "intent": "FILL_PATIENT",
        "entities": [{"label": "PATIENT", "text": name_casings, "start": 0, "end": len(name_casings)}],
    })
    rows.append({
        "input": format_model_input(name_casings, expecting="doctor", last_patient="none"),
        "text": name_casings,
        "expecting": "doctor",
        "last_patient": "none",
        "intent": "FILL_DOCTOR",
        "entities": [{"label": "DOCTOR", "text": name_casings, "start": 0, "end": len(name_casings)}],
    })

    # 2. Same number "2" or time "4:30pm": expecting=patient/doctor/slot -> PICK_OPTION; expecting=none -> UNKNOWN
    opt = random.choice(["2", "the second one", "1", "first", "3"])
    exp_ctx = random.choice(["patient", "doctor", "slot"])
    rows.append({
        "input": format_model_input(opt, expecting=exp_ctx, last_patient="none"),
        "text": opt,
        "expecting": exp_ctx,
        "last_patient": "none",
        "intent": "PICK_OPTION",
        "entities": [],
    })
    rows.append({
        "input": format_model_input(opt, expecting="none", last_patient="none"),
        "text": opt,
        "expecting": "none",
        "last_patient": "none",
        "intent": "UNKNOWN",
        "entities": [],
    })

    tm = random.choice(TIMES)
    rows.append({
        "input": format_model_input(tm, expecting="slot", last_patient=pick_fake_name(pool, use_test_pool)),
        "text": tm,
        "expecting": "slot",
        "last_patient": "none",
        "intent": "PICK_OPTION",
        "entities": [{"label": "TIME", "text": tm, "start": 0, "end": len(tm)}],
    })

    # 3. Follow-ups with last_patient=<name> vs none
    lp = pick_fake_name(pool, use_test_pool)
    followup_map = [
        ("and his allergies?", "GET_ALLERGIES"),
        ("her vitals", "GET_VITALS"),
        ("his visits?", "GET_VISITS"),
        ("chief complaint?", "GET_CHIEF_COMPLAINT"),
    ]
    ftext, fintent = random.choice(followup_map)
    rows.append({
        "input": format_model_input(ftext, expecting="none", last_patient=lp),
        "text": ftext,
        "expecting": "none",
        "last_patient": lp,
        "intent": fintent,
        "entities": [],
    })
    return rows


def load_staff_csv(path: Path) -> list:
    if not path.exists():
        return []
    rows = []
    with open(path, "r", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for r in reader:
            text = (r.get("text") or "").strip()
            intent = (r.get("expected_intent") or "").strip()
            if not text or not intent or intent not in INTENT_LIST:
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
                        lbl = lbl.strip()
                        val = val.strip()
                        idx = text.lower().find(val.lower())
                        if idx != -1:
                            entities.append({
                                "label": lbl,
                                "text": text[idx : idx + len(val)],
                                "start": idx,
                                "end": idx + len(val),
                            })
            rows.append({
                "input": format_model_input(text, expecting=expecting, last_patient=last_patient),
                "text": text,
                "expecting": expecting,
                "last_patient": last_patient,
                "intent": intent,
                "entities": entities,
            })
    return rows


def build_all(preview_only: bool = False):
    intents_cfg = load_json(TEMPLATES_DIR / "intents.json")
    pool = load_json(TEMPLATES_DIR / "names_pool.json")
    departments = load_json(TEMPLATES_DIR / "departments.json")["departments"]
    synonyms = load_json(TEMPLATES_DIR / "synonyms.json")

    train_rows, val_rows, test_rows = [], [], []

    for intent, cfg in intents_cfg.items():
        target = cfg["target_count"]
        n_train = int(target * 0.80)
        n_val = int(target * 0.10)
        n_test = target - n_train - n_val

        for _ in range(n_train):
            tpl = random.choice(cfg["train_templates"])
            expecting = cfg.get("default_expecting", "none")
            lp = pick_fake_name(pool, False) if cfg.get("needs_last_patient") and random.random() < 0.4 else "none"
            ex = fill_template(tpl, pool, departments, use_test_pool=False, synonyms=synonyms, expecting=expecting, last_patient=lp)
            train_rows.append({**ex, "intent": intent})

        for _ in range(n_val):
            tpl = random.choice(cfg["train_templates"])
            expecting = cfg.get("default_expecting", "none")
            lp = pick_fake_name(pool, False) if cfg.get("needs_last_patient") and random.random() < 0.4 else "none"
            ex = fill_template(tpl, pool, departments, use_test_pool=False, synonyms=synonyms, expecting=expecting, last_patient=lp)
            val_rows.append({**ex, "intent": intent})

        for _ in range(n_test):
            tpl = random.choice(cfg["test_templates"])
            expecting = cfg.get("default_expecting", "none")
            lp = pick_fake_name(pool, True) if cfg.get("needs_last_patient") and random.random() < 0.4 else "none"
            ex = fill_template(tpl, pool, departments, use_test_pool=True, synonyms=synonyms, expecting=expecting, last_patient=lp)
            test_rows.append({**ex, "intent": intent})

    # Add context-dependent contrastive examples
    for _ in range(180):
        train_rows.extend(generate_context_dependent_examples(pool, use_test_pool=False))
    for _ in range(25):
        val_rows.extend(generate_context_dependent_examples(pool, use_test_pool=False))
    for _ in range(25):
        test_rows.extend(generate_context_dependent_examples(pool, use_test_pool=True))

    # Merge staff_sentences_template.csv into training only
    staff_rows = load_staff_csv(BASE_DIR / "staff_sentences_template.csv")
    train_rows.extend(staff_rows)

    random.shuffle(train_rows)
    random.shuffle(val_rows)
    random.shuffle(test_rows)

    if preview_only:
        print("=== 30 SAMPLE ROWS PREVIEW ===")
        # Ensure we show diverse intents & context examples
        shown = []
        seen_intents = set()
        for r in train_rows:
            if r["intent"] not in seen_intents or r["expecting"] != "none" or r["last_patient"] != "none":
                shown.append(r)
                seen_intents.add(r["intent"])
            if len(shown) >= 30:
                break
        for idx, r in enumerate(shown[:30], 1):
            print(f"{idx:2d}. [{r['intent']}] ctx=(exp={r['expecting']}, lp={r['last_patient']}) | text=\"{r['text']}\" | ents={[(e['label'], e['text']) for e in r['entities']]}")
        return

    def write_jsonl(p: Path, rows: list):
        with open(p, "w", encoding="utf-8") as f:
            for row in rows:
                f.write(json.dumps(row, ensure_ascii=False) + "\n")

    write_jsonl(BASE_DIR / "train.jsonl", train_rows)
    write_jsonl(BASE_DIR / "val.jsonl", val_rows)
    write_jsonl(BASE_DIR / "test.jsonl", test_rows)

    all_rows = train_rows + val_rows + test_rows
    intent_counts = Counter(r["intent"] for r in all_rows)
    entity_counts = Counter(e["label"] for r in all_rows for e in r["entities"])
    print(f"Generated {len(all_rows)} examples (train={len(train_rows)}, val={len(val_rows)}, test={len(test_rows)})")
    print("Counts per intent:")
    for k in INTENT_LIST:
        print(f"  {k:22s}: {intent_counts[k]}")
    print("Entity counts:")
    for k, v in sorted(entity_counts.items()):
        print(f"  {k:12s}: {v}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--preview", action="store_true", help="Preview 30 sample rows without writing files")
    args = parser.parse_args()
    build_all(preview_only=args.preview)
