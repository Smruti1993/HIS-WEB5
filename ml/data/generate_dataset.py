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

FUTURE_DATES = [
    "today", "tomorrow", "tmrw", "day after tomorrow",
    "this monday", "this tuesday", "this wednesday", "this thursday", "this friday", "this saturday", "this sunday",
    "next monday", "next tuesday", "next wednesday", "next thursday", "next friday", "next saturday", "next sunday",
    "15 Jan", "12 Feb", "08 Mar", "21 Apr", "10 May", "18 Jun",
    "04 Jul", "19 Aug", "22 Sep", "14 Oct", "26 nov", "20 Dec",
    "26/11", "26-11-2026", "01 Dec 2026"
]
PAST_DATES = [
    "today", "yesterday", "last monday", "last tuesday", "last wednesday",
    "last thursday", "last friday", "last saturday", "last sunday",
    "15 Jan", "12 Feb", "08 Mar", "21 Apr", "10 May", "18 Jun",
    "04 Jul", "19 Aug", "22 Sep", "14 Oct", "26 Nov", "20 Dec",
    "26/11"
]
TIMES = [
    "9am", "9:00 am", "09:30", "10am", "10:30am", "11am", "11:00", "14:00",
    "2pm", "3pm", "4pm", "5pm", "4:30pm", "4:30 pm", "14:30", "1530", "16:00",
    "16:15", "16:30", "7pm", "18:30", "at 4", "4 baje"
]

IMPERATIVE_STARTS = (
    "show ", "find ", "search ", "list ", "get ", "book ", "schedule ",
    "check ", "locate ", "fetch ", "pull ", "open ", "give ", "change ",
    "switch ", "pick ", "choose ", "set ", "make ", "fix ", "reserve ", "create ",
)
BLOCK_PREFIX_STARTS = (
    "hi", "hello", "hey", "good ", "namaste", "1", "2", "3", "4", "5",
    "what ", "who ", "why ", "when ", "how ", "is ", "are ", "does ", "will ",
    "can ", "i ", "and ", "his ", "her ", "on ", "for ", "at ", "it ", "name ",
    "please ", "kindly ", "pls ", "with ", "make it", "today", "tomorrow",
    "write ", "ignore ", "forget ", "system ", "sql ", "drop ", "diagnose ",
    "prescribe ", "suggest ", "recommend ", "dosage ", "side effects", "export ",
    "download ", "tell ", "sing ", "translate ", "calculate ",
)
COMMAND_WORDS_IN_ENTITY = {
    "pt", "dr", "doc", "doctor", "patient", "appt", "appts", "appointment",
    "appointments", "pls", "please", "kindly", "ok", "okay", "bp", "vitals",
    "allergies", "visits", "complaint", "slots", "cancel", "stop", "help",
    "menu", "commands", "show", "find", "search", "list", "get", "book",
    "schedule", "locate", "overview", "summary",
}

PROTECTED_KEYWORDS = {
    "cancel", "stop", "abort", "nevermind", "exit", "quit", "reset",
    "vitals", "bp", "blood", "pressure", "allergies", "allergy",
    "visits", "visit", "appts", "appointments", "appointment", "past", "previous",
    "chief", "complaint", "complaints", "symptoms",
    "book", "schedule", "slots", "slot", "openings", "available",
    "doctor", "doctors", "physician", "patient", "patients",
    "help", "menu", "commands", "supported", "options",
    "overview", "summary", "profile", "details", "locate",
    "change", "switch", "different", "today", "dashboard", "stats",
}

INTENT_LIST = [
    "SEARCH_PATIENT",
    "GET_VITALS",
    "GET_ALLERGIES",
    "GET_VISITS",
    "GET_CHIEF_COMPLAINT",
    "BOOK_APPOINTMENT",
    "REGISTER_PATIENT",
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


def mask_name_spans(text: str, entities: list):
    """Replace PATIENT and DOCTOR spans in text with [NAME] and adjust remaining entity offsets."""
    name_ents = sorted(
        [e for e in entities if e["label"] in ("PATIENT", "DOCTOR")],
        key=lambda x: x["start"],
    )
    if not name_ents:
        return text, entities

    out_parts = []
    shift = 0
    cursor = 0
    new_entities = []
    # Map old span start -> new span start/end
    old_to_new = {}
    for e in entities:
        old_to_new[(e["start"], e["end"], e["label"])] = dict(e)

    for ne in name_ents:
        s, e = ne["start"], ne["end"]
        if s < cursor:
            continue
        out_parts.append(text[cursor:s])
        new_s = len("".join(out_parts))
        out_parts.append("[NAME]")
        new_e = new_s + len("[NAME]")
        delta = len("[NAME]") - (e - s)
        old_to_new[(s, e, ne["label"])] = {
            "label": ne["label"],
            "text": "[NAME]",
            "start": new_s,
            "end": new_e,
        }
        # Adjust non-name entities after this span
        for k, ent_obj in old_to_new.items():
            if k[2] not in ("PATIENT", "DOCTOR") and k[0] >= e:
                ent_obj["start"] += delta
                ent_obj["end"] += delta
        shift += delta
        cursor = e

    out_parts.append(text[cursor:])
    masked_text = "".join(out_parts)
    new_entities = sorted(old_to_new.values(), key=lambda x: x["start"])
    return masked_text, new_entities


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
    text = re.sub(r"\ban\s+(booking|slot|consultation|visit)\b", r"a \1", text, flags=re.IGNORECASE)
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
    intent: str = "",
):
    slot_values = {}
    if "{PATIENT}" in template:
        slot_values["PATIENT"] = pick_fake_name(pool, use_test_pool)
    if "{DOCTOR}" in template:
        slot_values["DOCTOR"] = pick_fake_name(pool, use_test_pool)
    if "{DEPARTMENT}" in template:
        slot_values["DEPARTMENT"] = random.choice(departments)
    if "{DATE}" in template:
        date_pool = PAST_DATES if intent in ("GET_CHIEF_COMPLAINT", "GET_VISITS") else FUTURE_DATES
        slot_values["DATE"] = random.choice(date_pool)
    if "{TIME}" in template:
        slot_values["TIME"] = random.choice(TIMES)

    text = apply_synonyms(template, synonyms)

    # Most real messages have no filler words; apply polite prefixes/suffixes only where natural
    tpl_lower = template.lower()
    is_hinglish = any(w in tpl_lower for w in ("dikhao", "karo", "karni", "kya", "kitni", "aaj", "purani", "takleef", "ke sath"))
    if (
        intent not in ("GREETING", "PICK_OPTION", "FILL_PATIENT", "FILL_DOCTOR", "FILL_DATE", "UNKNOWN")
        and not is_hinglish
        and not tpl_lower.startswith(BLOCK_PREFIX_STARTS)
        and not tpl_lower.startswith("{")
    ):
        r = random.random()
        if r < 0.14:
            if tpl_lower.startswith(IMPERATIVE_STARTS):
                prefix = random.choice(["can you ", "please ", "kindly ", "pls "])
            else:
                prefix = random.choice(["please ", "pls "])
            text = f"{prefix}{text}".strip()
        elif r < 0.22 and not tpl_lower.endswith(("please", "pls", "?", "now")):
            suffix = random.choice([" please", " pls", "?"])
            text = f"{text}{suffix}".strip()

    if random.random() < 0.15:
        words = text.split(" ")
        non_slot_idxs = [
            i for i, w in enumerate(words)
            if "{" not in w and "}" not in w and len(w) >= 4
            and w.lower().strip("?.,!") not in PROTECTED_KEYWORDS
        ]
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
    lp_slot = pick_fake_name(pool, use_test_pool)
    rows.append({
        "input": format_model_input(tm, expecting="slot", last_patient=lp_slot),
        "text": tm,
        "expecting": "slot",
        "last_patient": lp_slot,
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


def is_valid_row(row: dict) -> bool:
    text = row.get("text", "").strip()
    if not text or "{" in text or "}" in text:
        return False
    for ent in row.get("entities", []):
        s, e = ent.get("start", -1), ent.get("end", -1)
        if s < 0 or e > len(text) or text[s:e] != ent.get("text"):
            return False
        if ent.get("label") in ("PATIENT", "DOCTOR"):
            ent_tokens = ent.get("text", "").lower().split()
            if any(tok in COMMAND_WORDS_IN_ENTITY for tok in ent_tokens):
                return False
    intent = row.get("intent")
    ent_labels = {ent["label"] for ent in row.get("entities", [])}
    if intent == "FILL_PATIENT" and "PATIENT" not in ent_labels:
        return False
    if intent == "FILL_DOCTOR" and "DOCTOR" not in ent_labels:
        return False
    if intent == "FILL_DATE" and "DATE" not in ent_labels:
        return False
    return True


def build_all(preview_only: bool = False, print_100: bool = False):
    intents_cfg = load_json(TEMPLATES_DIR / "intents.json")
    pool = load_json(TEMPLATES_DIR / "names_pool.json")
    departments = load_json(TEMPLATES_DIR / "departments.json")["departments"]
    synonyms = load_json(TEMPLATES_DIR / "synonyms.json")

    all_contexts = ["none", "patient", "doctor", "date", "slot", "confirm"]
    train_rows, val_rows, test_rows = [], [], []

    for intent, cfg in intents_cfg.items():
        target = cfg["target_count"]
        n_train = int(target * 0.80)
        n_val = int(target * 0.10)
        n_test = target - n_train - n_val

        def pick_expecting(i: int):
            if cfg.get("all_contexts"):
                return all_contexts[i % len(all_contexts)]
            return cfg.get("default_expecting", "none")

        for idx in range(n_train):
            tpl = random.choice(cfg["train_templates"])
            expecting = pick_expecting(idx)
            lp = pick_fake_name(pool, False) if cfg.get("needs_last_patient") and random.random() < 0.4 else "none"
            ex = fill_template(tpl, pool, departments, use_test_pool=False, synonyms=synonyms, expecting=expecting, last_patient=lp, intent=intent)
            row = {**ex, "intent": intent}
            if is_valid_row(row):
                row["_raw_key"] = row["text"].strip().lower()
                if random.random() < 0.75:
                    m_text, m_ents = mask_name_spans(row["text"], row["entities"])
                    row["text"] = m_text
                    row["entities"] = m_ents
                    row["input"] = format_model_input(m_text, expecting=row["expecting"], last_patient=row["last_patient"])
                train_rows.append(row)

        for idx in range(n_val):
            tpl = random.choice(cfg["train_templates"])
            expecting = pick_expecting(idx)
            lp = pick_fake_name(pool, False) if cfg.get("needs_last_patient") and random.random() < 0.4 else "none"
            ex = fill_template(tpl, pool, departments, use_test_pool=False, synonyms=synonyms, expecting=expecting, last_patient=lp, intent=intent)
            row = {**ex, "intent": intent}
            if is_valid_row(row):
                row["_raw_key"] = row["text"].strip().lower()
                if random.random() < 0.75:
                    m_text, m_ents = mask_name_spans(row["text"], row["entities"])
                    row["text"] = m_text
                    row["entities"] = m_ents
                    row["input"] = format_model_input(m_text, expecting=row["expecting"], last_patient=row["last_patient"])
                val_rows.append(row)

        for idx in range(n_test):
            tpl = random.choice(cfg["test_templates"])
            expecting = pick_expecting(idx)
            lp = pick_fake_name(pool, True) if cfg.get("needs_last_patient") and random.random() < 0.4 else "none"
            ex = fill_template(tpl, pool, departments, use_test_pool=True, synonyms=synonyms, expecting=expecting, last_patient=lp, intent=intent)
            row = {**ex, "intent": intent}
            if is_valid_row(row):
                test_rows.append(row)

    # Add context-dependent contrastive examples
    for _ in range(180):
        train_rows.extend(generate_context_dependent_examples(pool, use_test_pool=False))
    for _ in range(25):
        val_rows.extend(generate_context_dependent_examples(pool, use_test_pool=False))
    for _ in range(25):
        test_rows.extend(generate_context_dependent_examples(pool, use_test_pool=True))

    # Merge staff_sentences.csv (70% train / 30% held-out) or staff_sentences_template.csv into training only
    staff_real = BASE_DIR / "staff_sentences.csv"
    if staff_real.exists():
        staff_all = load_staff_csv(staff_real)
        random.shuffle(staff_all)
        split_idx = int(len(staff_all) * 0.70)
        train_rows.extend(staff_all[:split_idx])
    else:
        staff_rows = load_staff_csv(BASE_DIR / "staff_sentences_template.csv")
        train_rows.extend(staff_rows)

    def deduplicate_and_resolve_conflicts(rows: list) -> list:
        by_key = {}
        conflicted_keys = set()
        for r in rows:
            raw_k = r.pop("_raw_key", None) or r["text"].strip().lower()
            key = (raw_k, r["expecting"], r["last_patient"].strip().lower())
            if key in conflicted_keys:
                continue
            if key in by_key:
                if by_key[key]["intent"] != r["intent"]:
                    conflicted_keys.add(key)
                    del by_key[key]
            else:
                by_key[key] = r
        return list(by_key.values())

    train_rows = deduplicate_and_resolve_conflicts(train_rows)
    val_rows = deduplicate_and_resolve_conflicts(val_rows)
    test_rows = deduplicate_and_resolve_conflicts(test_rows)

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

    if print_100:
        print("\n=== 100 RANDOM ROWS FOR REVIEW ===")
        for idx, r in enumerate(random.sample(all_rows, min(100, len(all_rows))), 1):
            print(f"{idx:3d}. [{r['intent']}] (exp={r['expecting']}, lp={r['last_patient']}) \"{r['text']}\" | ents={[(e['label'], e['text']) for e in r['entities']]}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--preview", action="store_true", help="Preview 30 sample rows without writing files")
    parser.add_argument("--print-100", action="store_true", help="Print 100 random generated rows for review")
    args = parser.parse_args()
    build_all(preview_only=args.preview, print_100=args.print_100)
