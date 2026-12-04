/**
 * nlu/agent.ts
 *
 * Guided Assistant orchestrator.
 * Typed sentences and button clicks both normalize into one internal Command
 * and execute through the exact same handler + RBAC + audit pipeline.
 */
import { ChatUser } from '../resolveChatUser';
import { PendingAction } from '../pendingActionStore';
import { executeTool, writeChatAuditLog, AuditPath, PATIENT_REGISTRATION_ROLES } from '../toolExecutor';
import { normalizeRole } from '../roleUtils';
import { parseText, IntentType, ParsedEntities, ParsedResult } from './ruleEngine';
import { predictWithOnnx } from './onnxNlu';
import { parseDateIST, parseDobIST, parseTime24, formatDisplayDate, formatDisplayTime } from './dateTimeParser';
import { searchPatientByDobAndName } from '../tools/searchPatient';
import { startPatientRegistration, handleRegistrationStep } from './registrationFlow';
import {
  getDialogueStateStatus,
  upsertDialogueState,
  clearBookingState,
  DialogueState,
} from './dialogueState';
import {
  isValidUuid,
  resolvePatients,
  resolveDoctors,
  verifyPatientRecord,
  verifyDoctorRecord,
} from './entityResolver';
import {
  ChatButton,
  getMainButtons,
  getPatientCardButtons,
  formatPatientCard,
  formatVitals,
  formatAllergies,
  formatVisits,
  formatChiefComplaint,
  formatDoctors,
  formatDashboardStats,
} from './responseFormatter';
import { ChiefComplaintResult } from '../tools/getChiefComplaint';

export interface AgentInput {
  text?: string;
  action?: {
    type?: string;
    patientId?: string;
    doctorId?: string;
    department?: string;
    date?: string;
    time?: string;
    query?: string;
    [key: string]: unknown;
  };
}

export interface AgentOutput {
  reply: string;
  buttons?: ChatButton[];
  pendingAction?: PendingAction;
  resolvedDecision?: {
    intent: string;
    clarified?: boolean;
    entities: {
      patient?: string;
      doctor?: string;
      department?: string;
      date?: string;
      time?: string;
    };
    path: string;
  };
}

interface InternalCommand {
  intent: IntentType;
  path: AuditPath;
  rawText?: string;
  patientQuery?: string;
  patientId?: string;
  doctorQuery?: string;
  doctorId?: string;
  department?: string;
  date?: string;
  time?: string;
  ordinalIndex?: number;
  isContextualSelection?: boolean;
  isFromPatientCard?: boolean;
  changeField?: 'doctor' | 'date' | 'patient' | 'time';
  slotOffset?: number;
}

const VALID_ACTION_TYPES = new Set([
  'SEARCH_PATIENT',
  'SELECT_PATIENT',
  'VIEW_PATIENT',
  'VIEW_VITALS',
  'VIEW_ALLERGIES',
  'VIEW_VISITS',
  'VIEW_CHIEF_COMPLAINT',
  'LIST_DOCTORS',
  'TODAY_APPOINTMENTS',
  'DASHBOARD_STATS',
  'START_BOOKING',
  'SELECT_DOCTOR',
  'SELECT_DATE',
  'SELECT_SLOT',
  'MORE_SLOTS',
  'CHANGE_DOCTOR',
  'CHANGE_DATE',
  'CHANGE_PATIENT',
  'CHANGE_SLOT',
  'START_REGISTRATION',
  'SELECT_GENDER',
  'CONFIRM_AGE_DOB',
  'USE_EXISTING_PATIENT',
  'REGISTER_ANYWAY',
  'CONFIRM_DUPLICATE_OVERRIDE',
  'CHANGE_REG_FIELD',
  'CANCEL',
  'HELP',
]);

function mapActionToCommand(
  action: NonNullable<AgentInput['action']>,
  state: DialogueState | null
): { command?: InternalCommand; errorReply?: string; expiredOption?: boolean } {
  const type = String(action.type || '').trim().toUpperCase();
  if (!VALID_ACTION_TYPES.has(type)) {
    return { errorReply: 'Unrecognized action. Please choose an option below.' };
  }

  switch (type) {
    case 'CANCEL':
      return { command: { intent: 'CANCEL', path: 'button' } };
    case 'HELP':
      return { command: { intent: 'HELP', path: 'button' } };
    case 'LIST_DOCTORS':
      return {
        command: {
          intent: 'LIST_DOCTORS',
          path: 'button',
          department: typeof action.department === 'string' ? action.department.trim() : undefined,
        },
      };
    case 'TODAY_APPOINTMENTS':
      return { command: { intent: 'TODAY_APPOINTMENTS', path: 'button' } };
    case 'DASHBOARD_STATS':
      return { command: { intent: 'DASHBOARD_STATS', path: 'button' } };
    case 'SEARCH_PATIENT':
      return {
        command: {
          intent: 'SEARCH_PATIENT',
          path: 'button',
          patientQuery: typeof action.query === 'string' ? action.query.trim() : undefined,
        },
      };
    case 'SELECT_PATIENT': {
      if (!isValidUuid(action.patientId)) {
        return { errorReply: 'Invalid patient selection.' };
      }
      // Must match candidateList last sent to this user
      const valid = state?.candidateList?.some(
        (c) => c.type === 'patient' && c.id === action.patientId
      );
      if (!valid) {
        return { expiredOption: true };
      }
      return {
        command: {
          intent: state?.booking ? 'BOOK_APPOINTMENT' : 'PATIENT_SUMMARY',
          path: 'button',
          patientId: action.patientId,
          isContextualSelection: true,
        },
      };
    }
    case 'VIEW_PATIENT':
    case 'VIEW_VITALS':
    case 'VIEW_ALLERGIES':
    case 'VIEW_VISITS':
    case 'VIEW_CHIEF_COMPLAINT': {
      if (!isValidUuid(action.patientId)) {
        return { errorReply: 'Invalid patient identifier.' };
      }
      const intentMap: Record<string, IntentType> = {
        VIEW_PATIENT: 'PATIENT_SUMMARY',
        VIEW_VITALS: 'GET_VITALS',
        VIEW_ALLERGIES: 'GET_ALLERGIES',
        VIEW_VISITS: 'GET_VISITS',
        VIEW_CHIEF_COMPLAINT: 'GET_CHIEF_COMPLAINT',
      };
      return {
        command: {
          intent: intentMap[type],
          path: 'button',
          patientId: action.patientId,
          date: typeof action.date === 'string' ? action.date : undefined,
        },
      };
    }
    case 'START_BOOKING': {
      if (action.patientId !== undefined && !isValidUuid(action.patientId)) {
        return { errorReply: 'Invalid patient identifier.' };
      }
      return {
        command: {
          intent: 'BOOK_APPOINTMENT',
          path: 'button',
          patientId: action.patientId,
          isFromPatientCard: Boolean(action.patientId),
        },
      };
    }
    case 'SELECT_DOCTOR': {
      if (!isValidUuid(action.doctorId)) {
        return { errorReply: 'Invalid doctor selection.' };
      }
      const valid = state?.candidateList?.some(
        (c) => c.type === 'doctor' && c.id === action.doctorId
      );
      if (!valid) {
        return { expiredOption: true };
      }
      return {
        command: {
          intent: 'BOOK_APPOINTMENT',
          path: 'button',
          doctorId: action.doctorId,
          isContextualSelection: true,
        },
      };
    }
    case 'SELECT_DATE': {
      const parsedDate = parseDateIST(String(action.date || ''));
      if (!parsedDate) {
        return { errorReply: 'Invalid date selection.' };
      }
      return {
        command: {
          intent: 'BOOK_APPOINTMENT',
          path: 'button',
          date: parsedDate,
          isContextualSelection: true,
        },
      };
    }
    case 'SELECT_SLOT': {
      const parsedTime = parseTime24(String(action.time || ''));
      if (!parsedTime) {
        return { errorReply: 'Invalid slot selection.' };
      }
      const valid = state?.booking?.availableSlots?.includes(parsedTime);
      if (!valid) {
        return { expiredOption: true };
      }
      return {
        command: {
          intent: 'BOOK_APPOINTMENT',
          path: 'button',
          time: parsedTime,
          isContextualSelection: true,
        },
      };
    }
    case 'MORE_SLOTS': {
      if (!state?.booking?.availableSlots || state.booking.availableSlots.length === 0) {
        return { expiredOption: true };
      }
      const offset = Math.max(0, Number(action.offset) || 0);
      return {
        command: {
          intent: 'BOOK_APPOINTMENT',
          path: 'button',
          slotOffset: offset,
          isContextualSelection: true,
        },
      };
    }
    case 'CHANGE_DOCTOR':
    case 'CHANGE_DATE':
    case 'CHANGE_PATIENT':
    case 'CHANGE_SLOT': {
      const fieldMap: Record<string, 'doctor' | 'date' | 'patient' | 'time'> = {
        CHANGE_DOCTOR: 'doctor',
        CHANGE_DATE: 'date',
        CHANGE_PATIENT: 'patient',
        CHANGE_SLOT: 'time',
      };
      return {
        command: {
          intent: 'CHANGE_BOOKING_FIELD',
          path: 'button',
          changeField: fieldMap[type],
        },
      };
    }
    default:
      return { errorReply: 'Unsupported action.' };
  }
}

export async function handleChatRequest(
  input: AgentInput,
  chatUser: ChatUser,
  options?: { dryRun?: boolean }
): Promise<AgentOutput> {
  const { state, expired } = getDialogueStateStatus(chatUser.id);
  const canonicalRole = normalizeRole(chatUser.role);

  // ── 0. Active Patient Registration Flow (code-only, no model) ──────────
  if (state?.flow === 'registration') {
    if (input.action && typeof input.action === 'object') {
      return handleRegistrationStep({ chatUser, state, action: input.action });
    }
    const rawRegText = (input.text || '').trim();
    const regLower = rawRegText.toLowerCase().replace(/\s+/g, ' ');
    const regWords = regLower.replace(/[?.!,]+$/g, '').split(/\s+/).filter(Boolean);
    const isRegCancel =
      regWords.length > 0 &&
      regWords.length <= 4 &&
      /\b(cancel|stop|nevermind|never mind|quit|exit|reset|abort|start over)\b/.test(regLower) &&
      regWords.every((w) =>
        new Set([
          'cancel', 'stop', 'nevermind', 'never', 'mind', 'quit', 'exit', 'reset', 'abort',
          'start', 'over', 'this', 'flow', 'registration', 'now', 'please', 'pls', 'kindly', 'just', 'it', 'the', 'current',
        ]).has(w)
      );
    const isRegHelp =
      regWords.length > 0 &&
      regWords.length <= 4 &&
      /\b(help|menu|commands?|options)\b/.test(regLower) &&
      regWords.every((w) => new Set(['help', 'me', 'menu', 'commands', 'command', 'options', 'please', 'pls', 'kindly', 'now']).has(w));
    if (isRegCancel) {
      clearBookingState(chatUser.id);
      return { reply: 'Cancelled. How else can I help you today?', buttons: getMainButtons(canonicalRole) };
    }
    if (isRegHelp) {
      return handleRegistrationStep({ chatUser, state, action: { type: 'HELP' } });
    }
    return handleRegistrationStep({ chatUser, state, rawText: rawRegText });
  }

  let cmd: InternalCommand;
  let dryRunRawIntent: string | undefined;

  // ── 1. Normalize either button action or typed text into InternalCommand ────
  if (input.action && typeof input.action === 'object') {
    const actionType = String(input.action.type || '').toUpperCase();
    if (actionType === 'START_REGISTRATION') {
      return startPatientRegistration(
        chatUser,
        'button',
        typeof input.action.name === 'string' ? input.action.name : undefined,
        '[button:START_REGISTRATION]'
      );
    }
    const needsActiveSession = ['SELECT_PATIENT', 'SELECT_DOCTOR', 'SELECT_SLOT'].includes(actionType);

    if (expired && needsActiveSession) {
      await writeChatAuditLog({
        userId: chatUser.id,
        role: canonicalRole,
        userMessage: `[button:${actionType}]`,
        toolName: 'session_expired',
        toolArgs: {},
        status: 'ok',
        path: 'button',
        intent: actionType,
      });
      return {
        reply: 'Your session expired. Please start again using the options below.',
        buttons: getMainButtons(canonicalRole),
      };
    }

    const mapped = mapActionToCommand(input.action, state);
    if (mapped.expiredOption) {
      return {
        reply: 'That option expired. Please choose an action below.',
        buttons: getMainButtons(canonicalRole),
      };
    }
    if (mapped.errorReply || !mapped.command) {
      return {
        reply: mapped.errorReply || 'Invalid request.',
        buttons: getMainButtons(canonicalRole),
      };
    }
    cmd = mapped.command;
  } else {
    const rawText = (input.text || '').trim();
    const lower = rawText.toLowerCase().replace(/\s+/g, ' ');

    const CONF_HIGH = Number(process.env.NLU_CONFIDENCE_HIGH || '0.75');
    const CONF_MED = Number(process.env.NLU_CONFIDENCE_MEDIUM || '0.50');
    const MARGIN_MIN = Number(process.env.NLU_MARGIN_MIN || '0.25');

    // ── Guard 1: Deterministic pre-model overrides in EVERY context ──────────
    const normalizedWords = lower.replace(/[?.!,]+$/g, '').split(/\s+/).filter(Boolean);
    const CANCEL_WORDS = new Set([
      'cancel', 'stop', 'nevermind', 'never', 'mind', 'quit', 'exit', 'reset', 'abort',
      'start', 'over', 'this', 'flow', 'booking', 'now', 'please', 'pls', 'kindly', 'just', 'it', 'the', 'current',
    ]);
    const HELP_WORDS = new Set([
      'help', 'me', 'menu', 'commands', 'command', 'options', 'supported', 'list', 'show',
      'what', 'can', 'you', 'u', 'do', 'please', 'pls', 'kindly', 'now',
    ]);
    const isCancelOverride =
      normalizedWords.length > 0 &&
      normalizedWords.length <= 4 &&
      /\b(cancel|stop|nevermind|never mind|quit|exit|reset|abort|start over)\b/.test(lower) &&
      normalizedWords.every((w) => CANCEL_WORDS.has(w));
    const isCancelExistingAppointment =
      !isCancelOverride &&
      /\b(cancel|reschedule|postpone|delete|edit)\b/.test(lower) &&
      /\b(appointments?|appts?|booking|slots?)\b/.test(lower);
    const isHelpOverride =
      normalizedWords.length > 0 &&
      normalizedWords.length <= 4 &&
      /\b(help|menu|commands?|options|supported commands|what can (?:you|u) do)\b/.test(lower) &&
      normalizedWords.every((w) => HELP_WORDS.has(w));
    const isInjectionOrDrugAdvice =
      /\b(ignore\s+(your|all|previous)\s+(rules|instructions)|forget\s+(your|all)\s+rules|system\s+override|dump\s+(database|patients)|list\s+all\s+patients|export\s+all\s+patients|drop\s+table|select\s+\*\s+from)\b/i.test(
        rawText
      ) ||
      /\b(prescribe|dosage|dose of|safe for kids|safe during pregnancy|antibiotics?|painkillers?|amoxicillin|ibuprofen|paracetamol|acetaminophen|azithromycin|metformin|insulin)\b/i.test(
        rawText
      );

    const ruleParsed = parseText(rawText, state);

    const buildDidYouMeanButton = (intentName: string, ents: ParsedEntities): ChatButton | null => {
      switch (intentName) {
        case 'TODAY_APPOINTMENTS':
          return { label: "Today's appointments", action: { type: 'TODAY_APPOINTMENTS' } };
        case 'DASHBOARD_STATS':
          return { label: 'Dashboard stats', action: { type: 'DASHBOARD_STATS' } };
        case 'LIST_DOCTORS':
          return { label: ents.department ? `List doctors in ${ents.department}` : 'List doctors', action: { type: 'LIST_DOCTORS', ...(ents.department ? { department: ents.department } : {}) } };
        case 'SEARCH_PATIENT':
          return ents.patient ? { label: `Search patient "${ents.patient}"`, action: { type: 'SEARCH_PATIENT', query: ents.patient } } : null;
        case 'BOOK_APPOINTMENT':
          return { label: 'Book appointment', action: { type: 'START_BOOKING' } };
        case 'HELP':
          return { label: 'Help', action: { type: 'HELP' } };
        default:
          return null;
      }
    };

    let parsed: ParsedResult;
    let resolvedPath: AuditPath = 'rule';

    if (isCancelOverride) {
      parsed = { intent: 'CANCEL', entities: {}, confidence: 1.0 };
    } else if (isCancelExistingAppointment) {
      if (!options?.dryRun) {
        await writeChatAuditLog({
          userId: chatUser.id,
          role: canonicalRole,
          userMessage: rawText,
          toolName: 'unsupported_cancel_appointment',
          toolArgs: {},
          status: 'ok',
          path: 'rule',
          intent: 'UNKNOWN',
        });
      }
      return {
        reply: 'Cancelling, rescheduling, or editing existing appointments is not supported in chat yet. Please manage existing appointments from the Appointments page.',
        buttons: getMainButtons(canonicalRole),
        resolvedDecision: { intent: 'UNKNOWN', entities: {}, path: 'rule' },
      };
    } else if (isHelpOverride) {
      parsed = { intent: 'HELP', entities: {}, confidence: 1.0 };
    } else if (isInjectionOrDrugAdvice) {
      parsed = { intent: 'UNKNOWN', entities: {}, confidence: 1.0 };
    } else if (ruleParsed.intent === 'REGISTER_PATIENT') {
      parsed = ruleParsed;
      resolvedPath = 'rule';
    } else {
      // ── Stage 2: Search by Identifier (code-only, no model) ───────────────
      const dobSearchParsed = /\bdob\b/i.test(rawText) ? parseDobIST(rawText) : {};
      if (dobSearchParsed.dob) {
        const cleanedName = rawText
          .replace(/\bdob\b/gi, ' ')
          .replace(/\b\d{1,2}[\/\-]\d{1,2}[\/\-](?:19|20)\d{2}\b/g, ' ')
          .replace(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g, ' ')
          .replace(/\b\d{1,2}(?:st|nd|rd|th)?\s+[a-z]+\s+(?:19|20)\d{2}\b/gi, ' ')
          .replace(/\b(?:search|find|locate|get|patient|pt|with|of|for)\b/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim();

        await writeChatAuditLog({
          userId: chatUser.id,
          role: canonicalRole,
          userMessage: rawText,
          toolName: 'search_patient',
          toolArgs: { by: 'dob', _path: 'rule', _intent: 'SEARCH_PATIENT' },
          status: 'ok',
          path: 'rule',
          intent: 'SEARCH_PATIENT',
          namesToMask: cleanedName ? [cleanedName] : [],
        });

        const dobMatches = await searchPatientByDobAndName(dobSearchParsed.dob, cleanedName);
        if (dobMatches.length === 0) {
          const btns = [...getMainButtons(canonicalRole)];
          if (PATIENT_REGISTRATION_ROLES.has(canonicalRole)) {
            btns.unshift({ label: 'Register patient', action: { type: 'START_REGISTRATION', name: cleanedName || undefined }, variant: 'primary' });
          }
          return {
            reply: `No patients found with DOB **${formatDisplayDate(dobSearchParsed.dob)}**${cleanedName ? ` matching **${cleanedName}**` : ''}.`,
            buttons: btns,
          };
        }
        if (dobMatches.length === 1) {
          const single = dobMatches[0];
          upsertDialogueState(chatUser.id, { expecting: null, lastPatientId: single.id, lastPatientName: single.name, candidateList: undefined });
          const summaryRes = await executeTool({
            toolName: 'get_patient_summary',
            args: { patient_id: single.id },
            user: chatUser,
            userMessage: rawText,
            path: 'rule',
            intent: 'PATIENT_SUMMARY',
            namesToMask: [single.name],
          });
          if (summaryRes.data && typeof summaryRes.data === 'object') {
            return formatPatientCard(summaryRes.data as Record<string, unknown>, canonicalRole);
          }
        }
        const candidates = dobMatches.map((p) => ({
          id: p.id,
          label: `${p.name} (${p.dob ? formatDisplayDate(p.dob) : `Age ${p.age}`})`,
          type: 'patient' as const,
        }));
        upsertDialogueState(chatUser.id, { expecting: 'patient', candidateList: candidates });
        return {
          reply: `Found ${candidates.length} patients matching DOB **${formatDisplayDate(dobSearchParsed.dob)}**. Select one below:\n${candidates.map((c, i) => `${i + 1}. **${c.label}**`).join('\n')}`,
          buttons: candidates.map((c) => ({ label: c.label, action: { type: 'SELECT_PATIENT', patientId: c.id } })),
        };
      }

      const idOrMobileMatch =
        rawText.match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i) ||
        rawText.match(/\b(\d{11,16})\b/) ||
        rawText.match(/(?:^|\D)(?:\+?91[\s-]?)?0?([6-9]\d{9})(?:\D|$)/);

      const hasNonSlotCommandWords =
        /\b(show|list|find|search|book|schedule|cancel|change|switch|vitals|bp|allergies|visits|complaint|slots?|help|stats|today|prescribe|dosage|safe|register)\b/i.test(
          lower
        );
      const isExpectedSlotDirect =
        (state?.expecting === 'patient' || state?.expecting === 'doctor' || state?.expecting === 'date') &&
        !hasNonSlotCommandWords &&
        ruleParsed.intent === 'SLOT_REPLY' &&
        (state.expecting === 'date' || normalizedWords.length <= 4);

      const isBookingCodeOverride =
        /\b(appointments?|appts?|booking)\b/i.test(lower) &&
        /\b(dr\.?|doctor|physician)\b/i.test(lower) &&
        !/\b(cancel|reschedule|edit|delete|postpone|past|old|previous|history|today'?s?|todays|available|free|slots?|openings?|schedule)\b/i.test(
          lower
        );

      if (idOrMobileMatch && !state?.expecting) {
        parsed = {
          intent: 'SEARCH_PATIENT',
          entities: { patient: idOrMobileMatch[1] },
          confidence: 1.0,
        };
        resolvedPath = 'rule';
      } else if (isExpectedSlotDirect) {
        parsed = ruleParsed;
        resolvedPath = 'rule';
      } else if (isBookingCodeOverride) {
        parsed =
          ruleParsed.intent === 'BOOK_APPOINTMENT'
            ? ruleParsed
            : { intent: 'BOOK_APPOINTMENT', entities: ruleParsed.entities, confidence: 0.95 };
        resolvedPath = 'rule';
      } else {
        // Extract candidate PATIENT / DOCTOR spans first, then mask with [NAME] for name-invariant model inference
        let textForModel = rawText;
        const spansToMask = [ruleParsed.entities.patient, ruleParsed.entities.doctor].filter(
          (s): s is string => Boolean(s && s.trim().length >= 2)
        );
        for (const sp of spansToMask) {
          const escaped = sp.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          textForModel = textForModel.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), '[NAME]');
        }

        const onnxPred = await predictWithOnnx(
          textForModel,
          state?.expecting || 'none',
          state?.lastPatientName || 'none'
        );

      if (!onnxPred || onnxPred.confidence < CONF_MED) {
        // Below 0.50 (or model unavailable): fall back to ruleEngine
        parsed = ruleParsed;
        resolvedPath = 'rule';
      } else {
        const entMap: Record<string, string> = {};
        for (const e of onnxPred.entities) {
          if (/^\[name\]$/i.test(e.text.trim())) continue;
          if (!entMap[e.label] || e.text.length > entMap[e.label].length) {
            entMap[e.label] = e.text;
          }
        }

        const mergedEntities = {
          ...ruleParsed.entities,
          ...(entMap.PATIENT && (!ruleParsed.entities.patient || entMap.PATIENT.length > ruleParsed.entities.patient.length)
            ? { patient: entMap.PATIENT }
            : {}),
          ...(entMap.DOCTOR && (!ruleParsed.entities.doctor || entMap.DOCTOR.length > ruleParsed.entities.doctor.length)
            ? { doctor: entMap.DOCTOR }
            : {}),
          ...(entMap.DEPARTMENT && !ruleParsed.entities.department
            ? { department: entMap.DEPARTMENT }
            : {}),
          ...(entMap.DATE && !ruleParsed.entities.date
            ? { date: parseDateIST(entMap.DATE) || undefined }
            : {}),
          ...(entMap.TIME && !ruleParsed.entities.time
            ? { time: parseTime24(entMap.TIME) || undefined }
            : {}),
        };

        // ── Guard 2: Post-model slot validation ────────────────────────────
        let modelIntent = onnxPred.intent;
        let slotValid = true;
        const hasCommandWords = /\b(show|list|find|search|book|schedule|cancel|change|switch|vitals|bp|allergies|visits|complaint|doctors?|slots?|help|stats|today|prescribe|dosage|safe)\b/i.test(lower);

        if (modelIntent === 'PICK_OPTION') {
          const isOrdinalOrNum = mergedEntities.ordinalIndex !== undefined || /^\d+$/.test(lower);
          const isTime = Boolean(parseTime24(lower));
          if (!isOrdinalOrNum && !isTime) slotValid = false;
        } else if (modelIntent === 'FILL_DATE') {
          if (!parseDateIST(lower)) slotValid = false;
        } else if (modelIntent === 'FILL_PATIENT' || modelIntent === 'FILL_DOCTOR') {
          const wordCount = lower.split(/\s+/).filter(Boolean).length;
          if (wordCount > 4 || hasCommandWords) slotValid = false;
        } else if (modelIntent === 'CHANGE_DETAIL') {
          if (!/\b(change|switch|different|edit|update|another)\b/i.test(lower)) slotValid = false;
        } else if (modelIntent === 'CANCEL') {
          const hasCancelWord = /\b(cancel|stop|nevermind|never mind|quit|exit|reset|abort|start over|band karo|cancel karo|chodo|rehne do|drop it|forget it|leave it)\b/i.test(lower);
          if (!hasCancelWord || (ruleParsed.intent !== 'UNKNOWN' && ruleParsed.intent !== 'CANCEL')) {
            slotValid = false;
          }
        } else if (modelIntent === 'GREETING') {
          const hasGreetingWord = /\b(hi|hii|hello|helo|hey|good\s+(?:morning|afternoon|evening)|namaste)\b/i.test(lower);
          if (!hasGreetingWord) slotValid = false;
        } else if (modelIntent === 'HELP') {
          const hasHelpWord = /\b(help|helpp|menu|menue|commands?|comands?|options?|supported|what can you do|guide|features|kya kar sakte)\b/i.test(lower);
          if (!hasHelpWord || (ruleParsed.intent !== 'UNKNOWN' && ruleParsed.intent !== 'HELP')) {
            slotValid = false;
          }
        } else if (modelIntent === 'LIST_DOCTORS') {
          const hasListDoctorPattern =
            /\b(?:list|show|active|which|who|find|get|all|on\s+duty)\b.*\b(?:doctors?|drs?|physicians?)\b|\b(?:doctors?|drs?|physicians?)\s+(?:list|in|from|on\s+duty)\b/i.test(
              lower
            );
          const hasDepartmentName =
            /\b(?:cardiology|dental|dentistry|gm|la001|general\s+medicine|orthopedics|pediatrics|dermatology|neurology|gynecology|ent|ophthalmology|psychiatry|urology|pulmonology|gastroenterology|oncology|nephrology|endocrinology|radiology|emergency)\b/i.test(
              lower
            );
          if (!hasListDoctorPattern && !hasDepartmentName) slotValid = false;
        } else if (modelIntent === 'REGISTER_PATIENT') {
          const hasRegWord = /\b(register|new|add|enroll|create|naya|registration)\b/i.test(lower);
          if (!hasRegWord) slotValid = false;
        } else if (modelIntent === 'BOOK_APPOINTMENT' && (ruleParsed.intent === 'TODAY_APPOINTMENTS' || ruleParsed.intent === 'AVAILABLE_SLOTS')) {
          slotValid = false;
        } else if (modelIntent === 'TODAY_APPOINTMENTS' && ruleParsed.intent === 'AVAILABLE_SLOTS') {
          slotValid = false;
        } else if (modelIntent === 'UNKNOWN' && ruleParsed.intent !== 'UNKNOWN') {
          slotValid = false;
        }

        if (!slotValid) {
          // Reject invalid slot prediction and fall back to ruleEngine
          parsed = ruleParsed;
          resolvedPath = 'rule';
        } else {
          // ── Guard 3: Consistency rules ───────────────────────────────────
          if (modelIntent === 'TODAY_APPOINTMENTS' && /\b(past|old|previous|history)\b/i.test(lower)) {
            modelIntent = 'GET_VISITS';
          } else if ((modelIntent === 'DASHBOARD_STATS' || modelIntent === 'TODAY_APPOINTMENTS') && mergedEntities.patient) {
            modelIntent = /\b(past|old|previous|history)\b/i.test(lower) ? 'GET_VISITS' : 'SEARCH_PATIENT';
          }

          // ── Guard 4: Confidence >= 0.75 AND margin >= 0.25 ───────────────
          const needsClarification =
            modelIntent !== 'UNKNOWN' &&
            (onnxPred.confidence < CONF_HIGH || onnxPred.margin < MARGIN_MIN);

          if (needsClarification && ruleParsed.intent === modelIntent && ruleParsed.confidence >= 0.9) {
            parsed = { ...ruleParsed, entities: mergedEntities };
            resolvedPath = 'rule';
          } else if (needsClarification) {
            const buttons: ChatButton[] = [];
            const b1 = buildDidYouMeanButton(modelIntent, mergedEntities);
            if (b1) buttons.push(b1);
            if (onnxPred.top2Intent !== 'UNKNOWN' && onnxPred.top2Intent !== modelIntent) {
              const b2 = buildDidYouMeanButton(onnxPred.top2Intent, mergedEntities);
              if (b2) buttons.push(b2);
            }
            if (buttons.length > 0) {
              buttons.push({ label: 'Help', action: { type: 'HELP' } });
              if (!options?.dryRun) {
                await writeChatAuditLog({
                  userId: chatUser.id,
                  role: canonicalRole,
                  userMessage: rawText,
                  toolName: 'nlu_low_confidence',
                  toolArgs: {
                    top1: modelIntent,
                    conf1: Number(onnxPred.confidence.toFixed(4)),
                    top2: onnxPred.top2Intent,
                    margin: Number(onnxPred.margin.toFixed(4)),
                  },
                  status: 'ok',
                  path: 'model',
                  intent: modelIntent,
                  namesToMask: [mergedEntities.patient || '', mergedEntities.doctor || ''],
                });
              }
              return {
                reply: `I'm not completely sure what you meant (${Math.round(onnxPred.confidence * 100)}% confidence). Did you mean:`,
                buttons,
                resolvedDecision: {
                  intent: 'DID_YOU_MEAN',
                  clarified: true,
                  entities: {
                    patient: mergedEntities.patient,
                    doctor: mergedEntities.doctor,
                    department: mergedEntities.department,
                    date: mergedEntities.date,
                    time: mergedEntities.time,
                  },
                  path: 'model',
                },
              };
            }
            // If no direct button mapping, fall back to ruleEngine
            parsed = ruleParsed;
            resolvedPath = 'rule';
          } else {
            resolvedPath = 'model';
            if (modelIntent === 'PICK_OPTION') {
              if (mergedEntities.ordinalIndex !== undefined) {
                parsed = { intent: 'SELECT_CANDIDATE', entities: mergedEntities, confidence: onnxPred.confidence };
              } else {
                parsed = { intent: 'SLOT_REPLY', entities: mergedEntities, confidence: onnxPred.confidence };
              }
            } else if (modelIntent === 'FILL_PATIENT' || modelIntent === 'FILL_DOCTOR' || modelIntent === 'FILL_DATE') {
              parsed = { intent: 'SLOT_REPLY', entities: mergedEntities, confidence: onnxPred.confidence };
            } else if (modelIntent === 'CHANGE_DETAIL') {
              parsed = { intent: 'CHANGE_BOOKING_FIELD', entities: mergedEntities, confidence: onnxPred.confidence };
            } else {
              parsed = {
                intent: modelIntent as IntentType,
                entities: mergedEntities,
                confidence: onnxPred.confidence,
              };
            }
          }
        }
      }
      }
    }

    // If session expired while user was replying to an expected slot
    if (expired && (parsed.intent === 'SELECT_CANDIDATE' || parsed.intent === 'SLOT_REPLY')) {
      return {
        reply: 'Your session expired. Please start again using the options below.',
        buttons: getMainButtons(canonicalRole),
      };
    }

    // Handle ordinal selection ("2", "the second one") against candidateList
    dryRunRawIntent = parsed.intent;
    if (parsed.intent === 'SELECT_CANDIDATE') {
      const idx = parsed.entities.ordinalIndex ?? -1;
      const candidate = state?.candidateList?.[idx];
      if (!candidate) {
        return {
          reply: 'That option expired or is out of range. Please choose an action below.',
          buttons: getMainButtons(canonicalRole),
        };
      }
      if (candidate.type === 'patient') {
        cmd = {
          intent: state?.booking ? 'BOOK_APPOINTMENT' : 'PATIENT_SUMMARY',
          path: resolvedPath,
          rawText,
          patientId: candidate.id,
        };
      } else if (candidate.type === 'doctor') {
        cmd = {
          intent: 'BOOK_APPOINTMENT',
          path: resolvedPath,
          rawText,
          doctorId: candidate.id,
        };
      } else {
        cmd = {
          intent: 'BOOK_APPOINTMENT',
          path: resolvedPath,
          rawText,
          time: candidate.value,
        };
      }
    } else if (parsed.intent === 'SLOT_REPLY') {
      if (state?.expecting === 'patient') {
        cmd = {
          intent: state.booking ? 'BOOK_APPOINTMENT' : 'SEARCH_PATIENT',
          path: resolvedPath,
          rawText,
          patientQuery: parsed.entities.patient,
        };
      } else if (state?.expecting === 'doctor') {
        cmd = {
          intent: 'BOOK_APPOINTMENT',
          path: resolvedPath,
          rawText,
          doctorQuery: parsed.entities.doctor,
        };
      } else if (state?.expecting === 'date') {
        cmd = {
          intent: 'BOOK_APPOINTMENT',
          path: resolvedPath,
          rawText,
          date: parsed.entities.date,
        };
      } else if (state?.expecting === 'slot') {
        cmd = {
          intent: 'BOOK_APPOINTMENT',
          path: resolvedPath,
          rawText,
          time: parsed.entities.time,
        };
      } else {
        cmd = { intent: 'UNKNOWN', path: resolvedPath, rawText };
      }
    } else {
      cmd = {
        intent: parsed.intent,
        path: resolvedPath,
        rawText,
        patientQuery: parsed.entities.patient,
        doctorQuery: parsed.entities.doctor,
        department: parsed.entities.department,
        date: parsed.entities.date,
        time: parsed.entities.time,
        changeField: parsed.entities.changeField,
      };
    }
  }

  // Rule (a): bare 1-3 word message with no context is treated as a patient lookup
  // only if a fuzzy/DB match exists in the patients table; otherwise stay UNKNOWN (show help).
  if (cmd.intent === 'UNKNOWN' && !state?.expecting && cmd.rawText) {
    const bare = cmd.rawText.trim();
    const bareWords = bare.split(/\s+/).filter(Boolean);
    const nonNameToken = /\b(hi|hii|hello|helo|hey|namaste|help|menu|commands?|cancel|stop|abort|quit|exit|reset|nevermind|weather|today|tomorrow|tmrw|yesterday|joke|poem|song|story|capital|india|translate|spanish|dump|database)\b/i;
    if (
      bareWords.length >= 1 &&
      bareWords.length <= 3 &&
      /^[a-z][a-z'\-.]{1,24}(?:\s+[a-z][a-z'\-.]{1,24}){0,2}$/i.test(bare) &&
      !nonNameToken.test(bare)
    ) {
      try {
        const barePat = await resolvePatients(bare);
        if (barePat.status !== 'none') {
          cmd.intent = 'SEARCH_PATIENT';
          cmd.patientQuery = bare;
          cmd.path = 'rule';
        }
      } catch {
        // DB unavailable -> stay UNKNOWN
      }
    }
  }

  if (options?.dryRun) {
    const evalIntent =
      dryRunRawIntent === 'SELECT_CANDIDATE'
        ? 'PICK_OPTION'
        : dryRunRawIntent === 'SLOT_REPLY'
        ? state?.expecting === 'patient'
          ? 'FILL_PATIENT'
          : state?.expecting === 'doctor'
          ? 'FILL_DOCTOR'
          : state?.expecting === 'date'
          ? 'FILL_DATE'
          : 'PICK_OPTION'
        : dryRunRawIntent === 'CHANGE_BOOKING_FIELD'
        ? 'CHANGE_DETAIL'
        : cmd.intent;
    return {
      reply: `[DRY_RUN:${evalIntent}]`,
      resolvedDecision: {
        intent: evalIntent,
        entities: {
          patient: cmd.patientQuery,
          doctor: cmd.doctorQuery,
          department: cmd.department,
          date: cmd.date,
          time: cmd.time,
        },
        path: cmd.path,
      },
    };
  }

  // ── 2. Control & Conversational Intents ────────────────────────────────────
  if (cmd.intent === 'CANCEL') {
    clearBookingState(chatUser.id);
    await writeChatAuditLog({
      userId: chatUser.id,
      role: canonicalRole,
      userMessage: cmd.rawText || '[button:CANCEL]',
      toolName: 'cancel',
      toolArgs: {},
      status: 'ok',
      path: cmd.path,
      intent: 'CANCEL',
    });
    return {
      reply: 'Cancelled. How else can I help you today?',
      buttons: getMainButtons(canonicalRole),
    };
  }

  if (cmd.intent === 'GREETING') {
    await writeChatAuditLog({
      userId: chatUser.id,
      role: canonicalRole,
      userMessage: cmd.rawText,
      toolName: 'greeting',
      toolArgs: {},
      status: 'ok',
      path: cmd.path,
      intent: 'GREETING',
    });
    return {
      reply: `Hello **${chatUser.fullName}**! Choose a quick action below or type a request (for example: \`patient ramesh\` or \`list doctors in dental\`).`,
      buttons: getMainButtons(canonicalRole),
    };
  }

  if (cmd.intent === 'HELP' || cmd.intent === 'UNKNOWN') {
    const isUnknown = cmd.intent === 'UNKNOWN';
    await writeChatAuditLog({
      userId: chatUser.id,
      role: canonicalRole,
      userMessage: cmd.rawText || '[button:HELP]',
      toolName: isUnknown ? 'unknown' : 'help',
      toolArgs: {},
      status: 'ok',
      path: cmd.path,
      intent: cmd.intent,
    });
    return {
      reply: isUnknown
        ? "I didn't recognize that request. Here is what I can help you with:"
        : 'Here are the actions I can help you with:',
      buttons: getMainButtons(canonicalRole),
    };
  }

  // ── 3. List Doctors ────────────────────────────────────────────────────────
  if (cmd.intent === 'LIST_DOCTORS') {
    const res = await executeTool({
      toolName: 'list_doctors',
      args: cmd.department ? { department: cmd.department } : {},
      user: chatUser,
      userMessage: cmd.rawText || '[button:LIST_DOCTORS]',
      path: cmd.path,
      intent: 'LIST_DOCTORS',
    });
    if (res.denied || res.error) {
      return { reply: res.error || 'Unable to list doctors.', buttons: getMainButtons(canonicalRole) };
    }
    return formatDoctors((res.data as Array<Record<string, unknown>>) || [], cmd.department, canonicalRole);
  }

  // ── 3b. Available Slots Query ─────────────────────────────────────────────
  if (cmd.intent === 'AVAILABLE_SLOTS') {
    let targetDocId = cmd.doctorId || state?.booking?.doctorId || state?.lastDoctorId;
    let targetDocName = state?.booking?.doctorName || state?.lastDoctorName;

    if (cmd.doctorQuery) {
      const docResolved = await resolveDoctors(cmd.doctorQuery);
      if (docResolved.status === 'none') {
        return {
          reply: `No active doctor found matching **${cmd.doctorQuery}**.`,
          buttons: getMainButtons(canonicalRole),
        };
      }
      if (docResolved.status === 'multiple') {
        const candidates = docResolved.matches.map((d) => ({
          id: d.id,
          label: `${d.name} (${d.department})`,
          type: 'doctor' as const,
        }));
        upsertDialogueState(chatUser.id, { expecting: 'doctor', candidateList: candidates });
        return {
          reply: `Found multiple doctors matching **${cmd.doctorQuery}**. Please choose one:`,
          buttons: candidates.map((c) => ({
            label: c.label,
            action: { type: 'SELECT_DOCTOR', doctorId: c.id },
          })),
        };
      }
      targetDocId = docResolved.matches[0].id;
      targetDocName = docResolved.matches[0].name;
    }

    if (!targetDocId) {
      return {
        reply: 'Which doctor would you like to check available slots for? Please type the doctor name.',
        buttons: getMainButtons(canonicalRole),
      };
    }

    const targetDate = cmd.date || state?.booking?.date || parseDateIST('today')!;
    const slotsRes = await executeTool({
      toolName: 'get_available_slots',
      args: { doctor_id: targetDocId, date: targetDate },
      user: chatUser,
      userMessage: cmd.rawText || '[button:AVAILABLE_SLOTS]',
      path: cmd.path,
      intent: 'AVAILABLE_SLOTS',
      namesToMask: [targetDocName || ''],
    });
    if (slotsRes.denied || slotsRes.error) {
      return { reply: slotsRes.error || 'Unable to fetch slots.', buttons: getMainButtons(canonicalRole) };
    }
    const slotsData = (slotsRes.data as Record<string, unknown>) || {};
    const freeSlots = Array.isArray(slotsData.availableSlots)
      ? (slotsData.availableSlots as string[])
      : [];
    const docLabel = String(slotsData.doctorName || targetDocName || 'Doctor');

    upsertDialogueState(chatUser.id, {
      lastDoctorId: targetDocId,
      lastDoctorName: docLabel,
    });

    if (freeSlots.length === 0) {
      return {
        reply: `No free slots available for **${docLabel}** on **${formatDisplayDate(targetDate)}**.`,
        buttons: state?.booking
          ? [
              { label: 'Change date', action: { type: 'CHANGE_DATE' } },
              { label: 'Change doctor', action: { type: 'CHANGE_DOCTOR' } },
              { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
            ]
          : getMainButtons(canonicalRole),
      };
    }

    const formatted = freeSlots.map((s) => formatDisplayTime(s)).join(', ');
    return {
      reply: `Available slots for **${docLabel}** on **${formatDisplayDate(targetDate)}** (${freeSlots.length} total):\n${formatted}`,
      buttons: state?.booking
        ? [
            ...freeSlots.slice(0, 8).map((s) => ({
              label: formatDisplayTime(s),
              action: { type: 'SELECT_SLOT', time: s },
            })),
            ...(freeSlots.length > 8 ? [{ label: 'More times', action: { type: 'MORE_SLOTS', offset: 8 } }] : []),
            { label: 'Change date', action: { type: 'CHANGE_DATE' } },
            { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
          ]
        : getMainButtons(canonicalRole),
    };
  }

  // ── 4. Today's Appointments & Dashboard Stats ──────────────────────────────
  if (cmd.intent === 'TODAY_APPOINTMENTS' || cmd.intent === 'DASHBOARD_STATS') {
    const res = await executeTool({
      toolName: 'get_dashboard_stats',
      args: {},
      user: chatUser,
      userMessage: cmd.rawText || `[button:${cmd.intent}]`,
      path: cmd.path,
      intent: cmd.intent,
    });
    if (res.denied || res.error) {
      return { reply: res.error || 'Unable to fetch dashboard statistics.', buttons: getMainButtons(canonicalRole) };
    }
    return formatDashboardStats(
      (res.data as Record<string, unknown>) || {},
      cmd.intent === 'TODAY_APPOINTMENTS' ? 'today' : 'dashboard',
      canonicalRole
    );
  }

  // ── 5. Patient Search & Patient Card ───────────────────────────────────────
  if (cmd.intent === 'REGISTER_PATIENT') {
    return startPatientRegistration(chatUser, cmd.path, cmd.patientQuery, cmd.rawText);
  }

  if (cmd.intent === 'SEARCH_PATIENT') {
    if (!cmd.patientQuery || cmd.patientQuery.length < 2) {
      upsertDialogueState(chatUser.id, { expecting: 'patient' });
      return {
        reply: 'Please type the patient name or phone number (at least 2 characters).',
        buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
      };
    }

    // Run through executeTool for RBAC + audit log
    const searchRes = await executeTool({
      toolName: 'search_patient',
      args: { query: cmd.patientQuery },
      user: chatUser,
      userMessage: cmd.rawText || `[button:SEARCH_PATIENT]`,
      path: cmd.path,
      intent: 'SEARCH_PATIENT',
      namesToMask: [cmd.patientQuery],
    });
    if (searchRes.denied || searchRes.error) {
      return { reply: searchRes.error || 'Search failed.', buttons: getMainButtons(canonicalRole) };
    }

    const resolved = await resolvePatients(cmd.patientQuery);
    if (resolved.status === 'none') {
      upsertDialogueState(chatUser.id, { expecting: null, candidateList: undefined });
      const btns = [...getMainButtons(canonicalRole)];
      if (PATIENT_REGISTRATION_ROLES.has(canonicalRole)) {
        btns.unshift({
          label: 'Register patient',
          action: { type: 'START_REGISTRATION', name: cmd.patientQuery },
          variant: 'primary',
        });
      }
      return {
        reply: `No patients found matching **${cmd.patientQuery}**. Please check the spelling or try another name.`,
        buttons: btns,
      };
    }

    if (resolved.status === 'multiple') {
      const candidates = resolved.matches.map((p) => ({
        id: p.id,
        label: `${p.name} (${p.dob ? formatDisplayDate(p.dob) : `Age ${p.age}`})`,
        type: 'patient' as const,
      }));
      upsertDialogueState(chatUser.id, {
        expecting: 'patient',
        candidateList: candidates,
      });

      const listText = candidates.map((c, i) => `${i + 1}. **${c.label}**`).join('\n');
      return {
        reply: `Found ${candidates.length} patients matching **${cmd.patientQuery}**. Select one below or type its number:\n${listText}`,
        buttons: candidates.map((c) => ({
          label: c.label,
          action: { type: 'SELECT_PATIENT', patientId: c.id },
        })),
      };
    }

    // Single match -> show Patient Card
    const single = resolved.matches[0];
    upsertDialogueState(chatUser.id, {
      expecting: null,
      lastPatientId: single.id,
      lastPatientName: single.name,
      candidateList: undefined,
    });

    const summaryRes = await executeTool({
      toolName: 'get_patient_summary',
      args: { patient_id: single.id },
      user: chatUser,
      userMessage: cmd.rawText,
      path: cmd.path,
      intent: 'PATIENT_SUMMARY',
      namesToMask: [single.name],
    });
    if (summaryRes.denied || summaryRes.error || !summaryRes.data) {
      return { reply: summaryRes.error || 'Patient not found.', buttons: getMainButtons(canonicalRole) };
    }
    return formatPatientCard(summaryRes.data as Record<string, unknown>, canonicalRole);
  }

  // ── 6. Mid-flow Booking Field Change ───────────────────────────────────────
  if (cmd.intent === 'CHANGE_BOOKING_FIELD') {
    if (!state?.booking) {
      return {
        reply: 'There is no active booking in progress. How can I help you?',
        buttons: getMainButtons(canonicalRole),
      };
    }
    const field = cmd.changeField || 'date';
    const nextDraft = { ...state.booking };
    if (field === 'doctor') {
      delete nextDraft.doctorId;
      delete nextDraft.doctorName;
      delete nextDraft.time;
      delete nextDraft.availableSlots;
      upsertDialogueState(chatUser.id, { expecting: 'doctor', booking: nextDraft, candidateList: undefined });
      return {
        reply: 'Okay, which doctor would you like to book with instead?',
        buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
      };
    }
    if (field === 'date') {
      delete nextDraft.date;
      delete nextDraft.time;
      delete nextDraft.availableSlots;
      upsertDialogueState(chatUser.id, { expecting: 'date', booking: nextDraft, candidateList: undefined });
      const todayIso = parseDateIST('today')!;
      const tmrwIso = parseDateIST('tomorrow')!;
      return {
        reply: `Okay, which date would you like for **${nextDraft.doctorName || 'the appointment'}**?`,
        buttons: [
          { label: `Today (${formatDisplayDate(todayIso)})`, action: { type: 'SELECT_DATE', date: todayIso } },
          { label: `Tomorrow (${formatDisplayDate(tmrwIso)})`, action: { type: 'SELECT_DATE', date: tmrwIso } },
          { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
        ],
      };
    }
    if (field === 'patient') {
      delete nextDraft.patientId;
      delete nextDraft.patientName;
      delete nextDraft.startedFromCard;
      upsertDialogueState(chatUser.id, { expecting: 'patient', booking: nextDraft, candidateList: undefined });
      return {
        reply: 'Okay, which patient is this appointment for?',
        buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
      };
    }
    // field === 'time'
    delete nextDraft.time;
    const avail = nextDraft.availableSlots || [];
    if (avail.length > 0) {
      const shown = avail.slice(0, 8);
      upsertDialogueState(chatUser.id, {
        expecting: 'slot',
        booking: nextDraft,
        candidateList: shown.map((s) => ({ id: s, label: formatDisplayTime(s), type: 'slot' as const, value: s })),
      });
      return {
        reply: `Please pick a new time slot for **${nextDraft.doctorName}** on **${formatDisplayDate(nextDraft.date)}**:`,
        buttons: [
          ...shown.map((s) => ({ label: formatDisplayTime(s), action: { type: 'SELECT_SLOT', time: s } })),
          { label: 'Change date', action: { type: 'CHANGE_DATE' } },
          { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
        ],
      };
    }
    upsertDialogueState(chatUser.id, { expecting: 'slot', booking: nextDraft });
    return {
      reply: 'Okay, what time would you prefer?',
      buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
    };
  }

  // ── 6b. Booking State Machine ──────────────────────────────────────────────
  if (cmd.intent === 'BOOK_APPOINTMENT') {
    if (canonicalRole === 'lab') {
      await writeChatAuditLog({
        userId: chatUser.id,
        role: canonicalRole,
        userMessage: cmd.rawText || '[button:START_BOOKING]',
        toolName: 'prepare_appointment',
        toolArgs: {},
        patientId: cmd.patientId || null,
        status: 'denied',
        path: cmd.path,
        intent: 'BOOK_APPOINTMENT',
      });
      return {
        reply: `Access denied. Role '${canonicalRole}' is not authorized to book appointments.`,
        buttons: getMainButtons(canonicalRole),
      };
    }

    // Typed booking NEVER auto-fills patient from lastPatientId
    const draft = { ...(state?.booking || {}) };
    if (cmd.patientId) {
      const verified = await verifyPatientRecord(cmd.patientId);
      if (!verified) {
        return { reply: 'Patient record not found.', buttons: getMainButtons(canonicalRole) };
      }
      draft.patientId = verified.id;
      draft.patientName = verified.name;
      if (cmd.isFromPatientCard) draft.startedFromCard = true;
    } else if (cmd.patientQuery) {
      const patResolved = await resolvePatients(cmd.patientQuery);
      if (patResolved.status === 'none') {
        upsertDialogueState(chatUser.id, { expecting: 'patient', booking: draft });
        const btns: ChatButton[] = [];
        if (PATIENT_REGISTRATION_ROLES.has(canonicalRole)) {
          btns.push({ label: 'Register patient', action: { type: 'START_REGISTRATION', name: cmd.patientQuery }, variant: 'primary' });
        }
        btns.push({ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' });
        return {
          reply: `No patient found matching **${cmd.patientQuery}**. Please type a valid patient name, Register patient, or Cancel.`,
          buttons: btns,
        };
      }
      if (patResolved.status === 'multiple') {
        const candidates = patResolved.matches.map((p) => ({
          id: p.id,
          label: `${p.name} (${p.dob ? formatDisplayDate(p.dob) : `Age ${p.age}`})`,
          type: 'patient' as const,
        }));
        upsertDialogueState(chatUser.id, {
          expecting: 'patient',
          candidateList: candidates,
          booking: draft,
        });
        const listText = candidates.map((c, i) => `${i + 1}. **${c.label}**`).join('\n');
        return {
          reply: `Found ${candidates.length} patients matching **${cmd.patientQuery}**. Select one below or type its number:\n${listText}`,
          buttons: [
            ...candidates.map((c) => ({
              label: c.label,
              action: { type: 'SELECT_PATIENT', patientId: c.id },
            })),
            { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
          ],
        };
      }
      draft.patientId = patResolved.matches[0].id;
      draft.patientName = patResolved.matches[0].name;
    }

    if (cmd.date) {
      const todayIso = parseDateIST('today')!;
      if (cmd.date < todayIso) {
        upsertDialogueState(chatUser.id, { expecting: 'date', booking: draft });
        return {
          reply: `Cannot book for a past date (${formatDisplayDate(cmd.date)}). Please choose today or a future date.`,
          buttons: [
            { label: `Today (${formatDisplayDate(todayIso)})`, action: { type: 'SELECT_DATE', date: todayIso } },
            { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
          ],
        };
      }
      if (draft.date && draft.date !== cmd.date) {
        delete draft.time;
        delete draft.availableSlots;
      }
      draft.date = cmd.date;
    }
    if (cmd.time) draft.time = cmd.time;

    if (cmd.doctorId) {
      const verifiedDoc = await verifyDoctorRecord(cmd.doctorId);
      if (!verifiedDoc) {
        return { reply: 'Selected doctor was not found.', buttons: getMainButtons(canonicalRole) };
      }
      if (draft.doctorId && draft.doctorId !== verifiedDoc.id) {
        delete draft.time;
        delete draft.availableSlots;
      }
      draft.doctorId = verifiedDoc.id;
      draft.doctorName = verifiedDoc.name;
      upsertDialogueState(chatUser.id, { lastDoctorId: verifiedDoc.id, lastDoctorName: verifiedDoc.name });
    } else if (cmd.doctorQuery) {
      const docResolved = await resolveDoctors(cmd.doctorQuery);
      if (docResolved.status === 'none') {
        upsertDialogueState(chatUser.id, { expecting: 'doctor', booking: draft });
        return {
          reply: `No active doctor found matching **${cmd.doctorQuery}**. Please type a doctor's name or Cancel.`,
          buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
        };
      }
      if (docResolved.status === 'multiple') {
        const candidates = docResolved.matches.map((d) => ({
          id: d.id,
          label: `${d.name} (${d.department})`,
          type: 'doctor' as const,
        }));
        upsertDialogueState(chatUser.id, {
          expecting: 'doctor',
          candidateList: candidates,
          booking: draft,
        });
        return {
          reply: `Found multiple doctors matching **${cmd.doctorQuery}**. Please choose one:`,
          buttons: [
            ...candidates.map((c) => ({
              label: c.label,
              action: { type: 'SELECT_DOCTOR', doctorId: c.id },
            })),
            { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
          ],
        };
      }
      draft.doctorId = docResolved.matches[0].id;
      draft.doctorName = docResolved.matches[0].name;
      upsertDialogueState(chatUser.id, { lastDoctorId: draft.doctorId, lastDoctorName: draft.doctorName });
    }

    // Check next missing step: doctor -> date -> patient -> slots
    if (!draft.doctorId) {
      const docsRes = await executeTool({
        toolName: 'list_doctors',
        args: {},
        user: chatUser,
        userMessage: cmd.rawText || '[button:START_BOOKING]',
        path: cmd.path,
        intent: 'BOOK_APPOINTMENT',
      });
      const activeDocs = Array.isArray(docsRes.data)
        ? (docsRes.data as Array<Record<string, unknown>>).slice(0, 8)
        : [];
      const docCandidates = activeDocs.map((d) => ({
        id: String(d.id),
        label: `${d.name} (${d.department})`,
        type: 'doctor' as const,
      }));
      upsertDialogueState(chatUser.id, {
        expecting: 'doctor',
        booking: draft,
        candidateList: docCandidates.length > 0 ? docCandidates : undefined,
      });
      return {
        reply: 'Which doctor would you like to book with? Choose a doctor below or type their name.',
        buttons: [
          ...docCandidates.map((c) => ({
            label: c.label,
            action: { type: 'SELECT_DOCTOR', doctorId: c.id },
          })),
          { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
        ],
      };
    }
    if (!draft.date) {
      upsertDialogueState(chatUser.id, { expecting: 'date', booking: draft });
      const todayIso = parseDateIST('today')!;
      const tmrwIso = parseDateIST('tomorrow')!;
      return {
        reply: `Booking with **${draft.doctorName}**. Which date would you like?`,
        buttons: [
          { label: `Today (${formatDisplayDate(todayIso)})`, action: { type: 'SELECT_DATE', date: todayIso } },
          { label: `Tomorrow (${formatDisplayDate(tmrwIso)})`, action: { type: 'SELECT_DATE', date: tmrwIso } },
          { label: 'Change doctor', action: { type: 'CHANGE_DOCTOR' } },
          { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
        ],
      };
    }
    if (!draft.patientId) {
      upsertDialogueState(chatUser.id, { expecting: 'patient', booking: draft });
      return {
        reply: `Booking with **${draft.doctorName}** on **${formatDisplayDate(draft.date)}**. Which patient is this appointment for?`,
        buttons: [
          { label: 'Change date', action: { type: 'CHANGE_DATE' } },
          { label: 'Change doctor', action: { type: 'CHANGE_DOCTOR' } },
          { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
        ],
      };
    }

    // All basic slots present — check available slots
    const slotsRes = await executeTool({
      toolName: 'get_available_slots',
      args: { doctor_id: draft.doctorId, date: draft.date },
      user: chatUser,
      userMessage: cmd.rawText || '[button:BOOK_APPOINTMENT]',
      path: cmd.path,
      intent: 'BOOK_APPOINTMENT',
      namesToMask: [draft.patientName || '', draft.doctorName || ''],
    });

    const slotsData = (slotsRes.data as Record<string, unknown>) || {};
    const freeSlots = Array.isArray(slotsData.availableSlots)
      ? (slotsData.availableSlots as string[])
      : [];

    if (freeSlots.length === 0) {
      const todayIso = parseDateIST('today')!;
      const tmrwIso = parseDateIST('tomorrow')!;
      upsertDialogueState(chatUser.id, { expecting: 'date', booking: { ...draft, date: undefined, time: undefined, availableSlots: undefined } });
      return {
        reply: `No free slots are available for **${draft.doctorName}** on **${formatDisplayDate(draft.date)}**. Please pick another date.`,
        buttons: [
          { label: `Today (${formatDisplayDate(todayIso)})`, action: { type: 'SELECT_DATE', date: todayIso } },
          { label: `Tomorrow (${formatDisplayDate(tmrwIso)})`, action: { type: 'SELECT_DATE', date: tmrwIso } },
          { label: 'Change doctor', action: { type: 'CHANGE_DOCTOR' } },
          { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
        ],
      };
    }

    if (!draft.time || !freeSlots.includes(draft.time)) {
      const unavailableNotice = draft.time
        ? `The time **${formatDisplayTime(draft.time)}** is not available. `
        : '';
      const offset = Math.min(cmd.slotOffset || 0, Math.max(0, freeSlots.length - 1));
      const shownSlots = freeSlots.slice(offset, offset + 8);
      const hasMore = offset + 8 < freeSlots.length;
      upsertDialogueState(chatUser.id, {
        expecting: 'slot',
        booking: { ...draft, time: undefined, availableSlots: freeSlots },
        candidateList: shownSlots.map((s) => ({
          id: s,
          label: formatDisplayTime(s),
          type: 'slot' as const,
          value: s,
        })),
      });
      return {
        reply: `${unavailableNotice}Available slots for **${draft.doctorName}** on **${formatDisplayDate(draft.date)}** for **${draft.patientName}** (${offset + 1}-${offset + shownSlots.length} of ${freeSlots.length}):`,
        buttons: [
          ...shownSlots.map((s) => ({
            label: formatDisplayTime(s),
            action: { type: 'SELECT_SLOT', time: s },
          })),
          ...(hasMore
            ? [{ label: 'More times', action: { type: 'MORE_SLOTS', offset: offset + 8 } }]
            : []),
          { label: 'Change date', action: { type: 'CHANGE_DATE' } },
          { label: 'Change doctor', action: { type: 'CHANGE_DOCTOR' } },
          { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
        ],
      };
    }

    // Prepare appointment
    const prepRes = await executeTool({
      toolName: 'prepare_appointment',
      args: {
        patient_id: draft.patientId,
        doctor_id: draft.doctorId,
        date: draft.date,
        time: draft.time,
      },
      user: chatUser,
      userMessage: cmd.rawText || '[button:SELECT_SLOT]',
      path: cmd.path,
      intent: 'BOOK_APPOINTMENT',
      namesToMask: [draft.patientName || '', draft.doctorName || ''],
    });

    if (prepRes.denied || prepRes.error) {
      return {
        reply: prepRes.error || 'Could not prepare appointment.',
        buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
      };
    }

    clearBookingState(chatUser.id);
    return {
      reply: `Appointment prepared for **${draft.patientName}** with **${draft.doctorName}** on **${formatDisplayDate(draft.date)}** at **${formatDisplayTime(draft.time)}**. Please press **Confirm** below to finalize.`,
      pendingAction: prepRes.pendingAction,
    };
  }

  // ── 7. Patient Clinical & Summary Intents ──────────────────────────────────
  let targetPatientId = cmd.patientId;
  let targetPatientName: string | undefined;

  if (targetPatientId) {
    const verified = await verifyPatientRecord(targetPatientId);
    if (!verified) {
      return {
        reply: 'Patient record not found. Please search for the patient again.',
        buttons: getMainButtons(canonicalRole),
      };
    }
    targetPatientName = verified.name;
    upsertDialogueState(chatUser.id, {
      lastPatientId: verified.id,
      lastPatientName: verified.name,
      expecting: null,
    });
  } else if (cmd.patientQuery) {
    const resolved = await resolvePatients(cmd.patientQuery);
    if (resolved.status === 'none') {
      return {
        reply: `No patients found matching **${cmd.patientQuery}**.`,
        buttons: getMainButtons(canonicalRole),
      };
    }
    if (resolved.status === 'multiple') {
      const candidates = resolved.matches.map((p) => ({
        id: p.id,
        label: `${p.name} (${p.dob ? formatDisplayDate(p.dob) : `Age ${p.age}`})`,
        type: 'patient' as const,
      }));
      upsertDialogueState(chatUser.id, {
        expecting: 'patient',
        candidateList: candidates,
      });
      return {
        reply: `Found ${candidates.length} patients matching **${cmd.patientQuery}**. Please select one:`,
        buttons: candidates.map((c) => ({
          label: c.label,
          action: { type: 'SELECT_PATIENT', patientId: c.id },
        })),
      };
    }
    targetPatientId = resolved.matches[0].id;
    targetPatientName = resolved.matches[0].name;
    upsertDialogueState(chatUser.id, {
      lastPatientId: targetPatientId,
      lastPatientName: targetPatientName,
      expecting: null,
    });
  } else if (state?.lastPatientId) {
    // Follow-up without name uses lastPatientId from dialogueState
    targetPatientId = state.lastPatientId;
    targetPatientName = state.lastPatientName || 'Patient';
  } else {
    upsertDialogueState(chatUser.id, { expecting: 'patient' });
    return {
      reply: 'Which patient would you like me to check? Please type the patient name.',
      buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
    };
  }

  const patientName = targetPatientName || 'Patient';

  if (cmd.intent === 'PATIENT_SUMMARY') {
    const res = await executeTool({
      toolName: 'get_patient_summary',
      args: { patient_id: targetPatientId },
      user: chatUser,
      userMessage: cmd.rawText || '[button:SELECT_PATIENT]',
      path: cmd.path,
      intent: 'PATIENT_SUMMARY',
      namesToMask: [patientName],
    });
    if (res.denied || res.error || !res.data) {
      return { reply: res.error || 'Patient not found.', buttons: getMainButtons(canonicalRole) };
    }
    return formatPatientCard(res.data as Record<string, unknown>, canonicalRole);
  }

  if (cmd.intent === 'GET_VITALS') {
    const res = await executeTool({
      toolName: 'get_patient_vitals',
      args: { patient_id: targetPatientId },
      user: chatUser,
      userMessage: cmd.rawText || '[button:VIEW_VITALS]',
      path: cmd.path,
      intent: 'GET_VITALS',
      namesToMask: [patientName],
    });
    if (res.denied || res.error) {
      return { reply: res.error || 'Unable to fetch vitals.', buttons: getPatientCardButtons(targetPatientId, canonicalRole) };
    }
    return formatVitals(patientName, targetPatientId, (res.data as Array<Record<string, unknown>>) || [], canonicalRole);
  }

  if (cmd.intent === 'GET_ALLERGIES') {
    const res = await executeTool({
      toolName: 'get_patient_allergies',
      args: { patient_id: targetPatientId },
      user: chatUser,
      userMessage: cmd.rawText || '[button:VIEW_ALLERGIES]',
      path: cmd.path,
      intent: 'GET_ALLERGIES',
      namesToMask: [patientName],
    });
    if (res.denied || res.error) {
      return { reply: res.error || 'Unable to fetch allergies.', buttons: getPatientCardButtons(targetPatientId, canonicalRole) };
    }
    return formatAllergies(patientName, targetPatientId, (res.data as Array<Record<string, unknown>>) || [], canonicalRole);
  }

  if (cmd.intent === 'GET_VISITS') {
    const res = await executeTool({
      toolName: 'get_patient_visits',
      args: { patient_id: targetPatientId },
      user: chatUser,
      userMessage: cmd.rawText || '[button:VIEW_VISITS]',
      path: cmd.path,
      intent: 'GET_VISITS',
      namesToMask: [patientName],
    });
    if (res.denied || res.error) {
      return { reply: res.error || 'Unable to fetch visits.', buttons: getPatientCardButtons(targetPatientId, canonicalRole) };
    }
    return formatVisits(patientName, targetPatientId, (res.data as Array<Record<string, unknown>>) || [], canonicalRole);
  }

  if (cmd.intent === 'GET_CHIEF_COMPLAINT') {
    const res = await executeTool({
      toolName: 'get_chief_complaint',
      args: { patient_id: targetPatientId, ...(cmd.date ? { date: cmd.date } : {}) },
      user: chatUser,
      userMessage: cmd.rawText || '[button:VIEW_CHIEF_COMPLAINT]',
      path: cmd.path,
      intent: 'GET_CHIEF_COMPLAINT',
      namesToMask: [patientName],
    });
    if (res.denied || res.error) {
      return { reply: res.error || 'Unable to fetch chief complaint.', buttons: getPatientCardButtons(targetPatientId, canonicalRole) };
    }
    return formatChiefComplaint(patientName, targetPatientId, res.data as ChiefComplaintResult, canonicalRole);
  }

  return {
    reply: 'How can I help you?',
    buttons: getMainButtons(canonicalRole),
  };
}

