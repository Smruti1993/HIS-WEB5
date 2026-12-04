/**
 * nlu/ruleEngine.ts
 *
 * Phase 1 deterministic parser: parseText(text, context) -> { intent, entities }
 * Entities are always plain text spans (never database IDs).
 *
 * Slot-first rule:
 *  If context.expecting is set (patient/doctor/date/slot), short replies
 *  ("ramesh sharma", "2", "4:30pm", "the second one") are interpreted as
 *  that expected slot BEFORE treating them as a new request.
 */
import { DialogueState } from './dialogueState';
import { parseDateIST, parseTime24 } from './dateTimeParser';

export type IntentType =
  | 'SEARCH_PATIENT'
  | 'PATIENT_SUMMARY'
  | 'GET_VITALS'
  | 'GET_ALLERGIES'
  | 'GET_VISITS'
  | 'GET_CHIEF_COMPLAINT'
  | 'LIST_DOCTORS'
  | 'AVAILABLE_SLOTS'
  | 'TODAY_APPOINTMENTS'
  | 'DASHBOARD_STATS'
  | 'BOOK_APPOINTMENT'
  | 'REGISTER_PATIENT'
  | 'CHANGE_BOOKING_FIELD'
  | 'SELECT_CANDIDATE'
  | 'SLOT_REPLY'
  | 'CANCEL'
  | 'GREETING'
  | 'HELP'
  | 'UNKNOWN';

export interface ParsedEntities {
  patient?: string;
  doctor?: string;
  department?: string;
  date?: string; // plain text span or normalized date
  time?: string; // plain text span or normalized time
  ordinalIndex?: number; // 0-based index for "2", "the second one"
  slotText?: string;
  changeField?: 'doctor' | 'date' | 'patient' | 'time';
}

export interface ParsedResult {
  intent: IntentType;
  entities: ParsedEntities;
  confidence: number;
}

const ORDINAL_MAP: Record<string, number> = {
  '1': 0, first: 0, '1st': 0, one: 0,
  '2': 1, second: 1, '2nd': 1, two: 1,
  '3': 2, third: 2, '3rd': 2, three: 2,
  '4': 3, fourth: 3, '4th': 3, four: 3,
  '5': 4, fifth: 4, '5th': 4, five: 4,
};

function parseOrdinal(text: string): number | null {
  const clean = text.trim().toLowerCase().replace(/^the\s+/, '').replace(/\s+one$/, '');
  if (clean in ORDINAL_MAP) {
    return ORDINAL_MAP[clean];
  }
  const numMatch = clean.match(/^#?([1-9]\d?)$/);
  if (numMatch) {
    return Number(numMatch[1]) - 1;
  }
  return null;
}

function cleanNameSpan(raw: string): string {
  return raw
    .replace(/\b(today|tomorrow|tmrw|tmr|please|pls|now|for me|details|info)\b/gi, '')
    .replace(/[?.!,]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLikelyNewFullCommand(lower: string): boolean {
  return /^(search|find|list|show|get|book|schedule|today|dashboard|hi|hello|help|cancel|allergies|vitals|visits|chief\s+complaint)\b/.test(
    lower
  ) && lower.split(/\s+/).length >= 2;
}

export function parseText(rawText: string, context?: DialogueState | null): ParsedResult {
  const text = (rawText || '').trim();
  const lower = text.toLowerCase().replace(/\s+/g, ' ');

  if (!text) {
    return { intent: 'UNKNOWN', entities: {}, confidence: 0 };
  }

  // 1. Global control intents always win (only when the entire message is essentially cancel/help)
  const words = lower.replace(/[?.!,]+$/g, '').split(/\s+/).filter(Boolean);
  const cancelWords = new Set([
    'cancel', 'stop', 'abort', 'nevermind', 'never', 'mind', 'exit', 'quit', 'reset',
    'start', 'over', 'this', 'flow', 'booking', 'now', 'please', 'pls', 'kindly', 'just', 'it', 'the', 'current',
  ]);
  if (
    words.length > 0 &&
    words.length <= 4 &&
    /\b(cancel|stop|abort|nevermind|never mind|exit|quit|reset|start over)\b/.test(lower) &&
    words.every((w) => cancelWords.has(w))
  ) {
    return { intent: 'CANCEL', entities: {}, confidence: 1.0 };
  }

  if (/^(hi|hello|hey|good morning|good afternoon|good evening)\b[!. ]*$/.test(lower)) {
    return { intent: 'GREETING', entities: {}, confidence: 1.0 };
  }

  const helpWords = new Set([
    'help', 'me', 'menu', 'commands', 'command', 'options', 'supported', 'list', 'show',
    'what', 'can', 'you', 'u', 'do', 'please', 'pls', 'kindly', 'now', '?',
  ]);
  if (
    words.length > 0 &&
    words.length <= 4 &&
    (/\b(help|what can (?:you|u) do|commands?|menu|options|supported commands)\b/.test(lower) || lower === '?') &&
    words.every((w) => helpWords.has(w))
  ) {
    return { intent: 'HELP', entities: {}, confidence: 1.0 };
  }

  // 2. Mid-flow booking field changes & slot-first interpretation
  if (context?.booking || context?.expecting) {
    // Allow mid-flow changes: "change doctor", "change date", "change patient", "change time"
    const changeMatch = lower.match(/\b(?:change|switch|different|edit|update)\s+(doctor|dr|date|day|patient|time|slot)\b/);
    if (changeMatch) {
      const rawField = changeMatch[1];
      const changeField =
        rawField === 'dr' || rawField === 'doctor'
          ? 'doctor'
          : rawField === 'day' || rawField === 'date'
          ? 'date'
          : rawField === 'patient'
          ? 'patient'
          : 'time';
      return {
        intent: 'CHANGE_BOOKING_FIELD',
        entities: { changeField },
        confidence: 0.95,
      };
    }
  }

  if (context?.expecting) {
    const ord = parseOrdinal(lower);
    if (ord !== null) {
      return {
        intent: 'SELECT_CANDIDATE',
        entities: { ordinalIndex: ord, slotText: text },
        confidence: 0.95,
      };
    }

    if (context.expecting === 'slot') {
      const t = parseTime24(lower);
      if (t) {
        return {
          intent: 'SLOT_REPLY',
          entities: { time: t, slotText: text },
          confidence: 0.95,
        };
      }
    }

    if (context.expecting === 'date' || (context.booking && !isLikelyNewFullCommand(lower) && parseDateIST(lower) && text.split(/\s+/).length <= 3)) {
      const d = parseDateIST(lower);
      if (d) {
        return {
          intent: 'SLOT_REPLY',
          entities: { date: d, slotText: text },
          confidence: 0.95,
        };
      }
    }

    if (
      (context.expecting === 'patient' || context.expecting === 'doctor') &&
      !isLikelyNewFullCommand(lower) &&
      text.split(/\s+/).length <= 4
    ) {
      const stripPrefix = context.expecting === 'doctor' ? /^(?:with\s+)?(?:dr\.?|doctor)\s+/i : /^(?:for\s+)?(?:patient|pt)\s+/i;
      const cleaned = cleanNameSpan(text.replace(stripPrefix, ''));
      if (cleaned.length >= 2) {
        return {
          intent: 'SLOT_REPLY',
          entities:
            context.expecting === 'patient'
              ? { patient: cleaned, slotText: text }
              : { doctor: cleaned, slotText: text },
          confidence: 0.9,
        };
      }
    }
  }

  // Extract any inline date/time spans for full sentences
  const inlineDate = parseDateIST(lower) || undefined;
  const inlineTime = parseTime24(lower) || undefined;

  // 3. Today's schedule / Doctor schedule (must run before general BOOK_APPOINTMENT so "schedule" is disambiguated)
  if (/\b(today'?s?|todays|today)\s+(appointments?|appts?|schedule)\b|\bhow many appointments\b/.test(lower)) {
    return { intent: 'TODAY_APPOINTMENTS', entities: { date: inlineDate }, confidence: 0.95 };
  }

  if (/\b(?:dr\.?|doctor|physician)\s+[a-z0-9.\s]+?\s+schedule\b|\bschedule\s+(?:of|for)\s+(?:dr\.?|doctor|physician)\s+[a-z0-9.\s]+/i.test(lower)) {
    const docMatch =
      lower.match(/\b(?:dr\.?|doctor|physician)\s+([a-z0-9.\s]+?)\s+schedule\b/i) ||
      lower.match(/\bschedule\s+(?:of|for)\s+(?:dr\.?|doctor|physician)\s+([a-z0-9.\s]+?)(?:\s+(?:on|for|today|tomorrow|tmrw)\b|$)/i);
    const entities: ParsedEntities = { ...(inlineDate ? { date: inlineDate } : {}) };
    if (docMatch?.[1]) {
      const d = cleanNameSpan(docMatch[1]);
      if (d.length >= 2) entities.doctor = d;
    }
    return { intent: 'AVAILABLE_SLOTS', entities, confidence: 0.94 };
  }

  // 4. Book appointment: explicit booking verbs, or verbless "appointment with dr X" / "appt patient dr X date"
  const hasBookingVerb = /\b(book|schedule|set\s*up|reserve|arrange|fix|create|make|get\s+me)\b.*\b(appointment|appt|slot|visit|booking)\b/i.test(lower);
  const hasVerblessBooking =
    /\b(appointments?|appts?|booking)\b/i.test(lower) &&
    /\b(dr\.?|doctor|physician)\b/i.test(lower) &&
    !/\b(cancel|reschedule|edit|delete|postpone|past|old|previous|history|today'?s?|todays)\b/i.test(lower);

  if (hasBookingVerb || hasVerblessBooking) {
    const entities: ParsedEntities = { date: inlineDate, time: inlineTime };
    const docMatch = lower.match(/\b(?:with|for)?\s*(?:dr\.?|doctor|physician)\s+([a-z0-9.\s]+?)(?:\s+(?:on|at|for|today|tomorrow|tmrw)\b|$)/i);
    if (docMatch?.[1]) {
      const d = cleanNameSpan(docMatch[1]);
      if (d.length >= 2) entities.doctor = d;
    }
    const patMatch =
      lower.match(/\b(?:patient)\s+([a-z0-9.\s]+?)(?:\s+(?:with|for|on|at|today|tomorrow|tmrw|dr|doctor|physician)\b|$)/i) ||
      lower.match(/\bfor\s+(?!today\b|tomorrow\b|tmrw\b|dr\b|doctor\b|physician\b)([a-z][a-z0-9.\s]{1,40})$/i);
    if (patMatch?.[1]) {
      const p = cleanNameSpan(patMatch[1]);
      if (p.length >= 2) entities.patient = p;
    }
    return { intent: 'BOOK_APPOINTMENT', entities, confidence: 0.92 };
  }

  if (/\b(dashboard|stats|statistics|summary|overview|how many patients)\b/.test(lower) && !/\b(?:patient|pt)\s+[a-z]{2,}/.test(lower)) {
    return { intent: 'DASHBOARD_STATS', entities: {}, confidence: 0.92 };
  }

  // 5. Available slots ("show me all available slots for this doctor", "free slots for dr sm tomorrow", "openings for physician ...")
  //    MUST run before LIST_DOCTORS so "show ... slots ... doctor" is not treated as list_doctors!
  if (/\b(available\s+slots?|free\s+slots?|time\s+slots?|slots?|availability|openings?)\b/.test(lower)) {
    const entities: ParsedEntities = { ...(inlineDate ? { date: inlineDate } : {}) };
    if (!/\b(this|that|same)\s+(?:doctor|physician)\b/.test(lower)) {
      const docMatch = lower.match(/\b(?:for|of|with)\s+(?:dr\.?|doctor|physician)\s+([a-z0-9.\s]+?)(?:\s+(?:on|for|today|tomorrow|tmrw)\b|$)/i);
      if (docMatch?.[1]) {
        const d = cleanNameSpan(docMatch[1]);
        if (d.length >= 2) entities.doctor = d;
      }
    }
    return { intent: 'AVAILABLE_SLOTS', entities, confidence: 0.94 };
  }

  // 6. List doctors ("list doctors in dental", "list active doctors")
  if (/\b(list|show|find|which|active|all)\b.*\b(doctors?|drs?)\b/.test(lower) || /^doctors?\b/.test(lower)) {
    const deptMatch = lower.match(/\b(?:in|from|for|dept|department)\s+([a-z\s]+?)$/i);
    const department = deptMatch?.[1] ? cleanNameSpan(deptMatch[1]) : undefined;
    return {
      intent: 'LIST_DOCTORS',
      entities: department ? { department } : {},
      confidence: 0.92,
    };
  }

  // 6. Follow-ups without a patient name ("and his allergies?", "his vitals", "their visits")
  if (/\b(his|her|their|same patient|that patient)\b/.test(lower) || /^(and\s+)?(vitals?|bp|blood pressure|allergies?|allergy|visits?|visit history|chief complaint|complaints?)\??$/.test(lower)) {
    if (/\b(vitals?|bp|blood pressure|temp|spo2|pulse)\b/.test(lower)) {
      return { intent: 'GET_VITALS', entities: {}, confidence: 0.9 };
    }
    if (/\b(allergies?|allergy)\b/.test(lower)) {
      return { intent: 'GET_ALLERGIES', entities: {}, confidence: 0.9 };
    }
    if (/\b(visits?|history)\b/.test(lower)) {
      return { intent: 'GET_VISITS', entities: {}, confidence: 0.9 };
    }
    if (/\b(chief\s+complaint|complaint|symptoms?)\b/.test(lower)) {
      return { intent: 'GET_CHIEF_COMPLAINT', entities: { date: inlineDate }, confidence: 0.9 };
    }
  }

  // 7. Patient clinical intents with name
  const extractTargetName = (pattern: RegExp): string | undefined => {
    const m = lower.match(pattern);
    if (!m?.[1]) return undefined;
    const cleaned = cleanNameSpan(m[1].replace(/^(patient|pt)\s+/i, ''));
    return cleaned.length >= 2 ? cleaned : undefined;
  };

  if (/\b(vitals?|vitlas|vitasl|bp|blood pressure|spo2|pulse|temperature)\b/.test(lower)) {
    const patient = extractTargetName(/\b(?:of|for|patient)\s+([a-z0-9.\s]+)$/i);
    return { intent: 'GET_VITALS', entities: patient ? { patient } : {}, confidence: 0.92 };
  }

  if (/\b(allergies?|allergy|allergic|alergies?|alergy|allrgies)\b/.test(lower)) {
    const patient = extractTargetName(/\b(?:of|for|patient)\s+([a-z0-9.\s]+)$/i);
    return { intent: 'GET_ALLERGIES', entities: patient ? { patient } : {}, confidence: 0.92 };
  }

  if (/\b(chief\s+complaint|cheif\s+complaint|complaint|complait|symptoms?|symtoms?)\b/.test(lower)) {
    const patient = extractTargetName(/\b(?:of|for|patient)\s+([a-z0-9.\s]+)$/i);
    return {
      intent: 'GET_CHIEF_COMPLAINT',
      entities: { ...(patient ? { patient } : {}), ...(inlineDate ? { date: inlineDate } : {}) },
      confidence: 0.92,
    };
  }

  if (/\b(visits?|vistis|visist|visit history|appointments?|appts?)\b/.test(lower)) {
    const patient = extractTargetName(/\b(?:of|for|patient)\s+([a-z0-9.\s]+)$/i);
    return { intent: 'GET_VISITS', entities: patient ? { patient } : {}, confidence: 0.9 };
  }

  // 8. Register patient ("register new patient", "new patient ramesh sharma", "add patient", "patient registration")
  //    Exclude "registration details/date/info/card of X" which stays SEARCH_PATIENT.
  const isRegDetailsQuery = /\bregistration\s+(?:details?|date|info|card)\b/i.test(lower);
  if (!isRegDetailsQuery) {
    const regMatch = lower.match(
      /^(?:(?:please|pls|kindly|can you)\s+)?(?:register\s+(?:a\s+)?(?:new\s+)?patient|new\s+patient|add\s+(?:a\s+)?(?:new\s+)?patient|create\s+patient(?:\s+record)?|patient\s+registration|new\s+registration|naya\s+patient\s+register\s+karo|register)(?:\s+(.+))?$/i
    );
    if (regMatch) {
      const rawName = (regMatch[1] || '').replace(/\b(please|pls|now|karo|record)\b/gi, '').trim();
      const patient = rawName.length >= 2 ? cleanNameSpan(rawName) : undefined;
      return {
        intent: 'REGISTER_PATIENT',
        entities: patient ? { patient } : {},
        confidence: 0.94,
      };
    }
  }

  // 9. Patient search ("patient sm", "find ramesh", "overview of patient imran jackson", "locate pt olivia", "get patient ritika dutta")
  const strippedForSearch = lower
    .replace(/^(?:please|pls|kindly|can you|can u|could you|help me)\s+/i, '')
    .replace(/\s+(?:please|pls|now)[?.!]*$/i, '')
    .replace(/[?.!]+$/g, '')
    .trim();
  const searchMatch = strippedForSearch.match(
    /^(?:(?:overview|ovreview|summary|profile|details|open\s+record|registration\s+(?:details?|date|info))\s+(?:of|for)\s+(?:(?:patient|pt)\s+)?|(?:search|find|locate|loacte|get|look\s*up)\s+(?:patient|pt)\s+|(?:patient|pt|search|find|locate|loacte|lookup|look\s+up)\s+)(.+)$/i
  );
  if (searchMatch?.[1]) {
    const patient = cleanNameSpan(searchMatch[1]);
    if (patient.length >= 2) {
      return { intent: 'SEARCH_PATIENT', entities: { patient }, confidence: 0.92 };
    }
  }

  return { intent: 'UNKNOWN', entities: {}, confidence: 0.1 };
}

