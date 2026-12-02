/**
 * nlu/registrationFlow.ts
 *
 * Code-driven (no ML model) multi-turn patient registration flow.
 * Stored in dialogueState (flow='registration', 30-min TTL).
 * Actual DB insert happens ONLY via POST /api/chat/confirm-action.
 */
import { ChatUser } from '../resolveChatUser';
import { PATIENT_REGISTRATION_ROLES, writeChatAuditLog, AuditPath } from '../toolExecutor';
import { normalizeRole } from '../roleUtils';
import { parseDobIST, parseAgeFromText, dobFromAgeIST, formatDisplayDate } from './dateTimeParser';
import {
  DialogueState,
  RegistrationDraft,
  upsertDialogueState,
  clearBookingState,
} from './dialogueState';
import {
  normalizeIndianMobile,
  findDuplicatePatients,
  prepareRegisterPatient,
} from '../tools/registerPatient';
import { executeTool } from '../toolExecutor';
import { ChatButton, getMainButtons, formatPatientCard } from './responseFormatter';
import { PendingAction } from '../pendingActionStore';

export interface RegistrationStepOutput {
  reply: string;
  buttons?: ChatButton[];
  pendingAction?: PendingAction;
}

const OTHER_COMMAND_REGEX =
  /^(?:list|show|get|book|schedule|today|dashboard|search|find|locate|vitals|bp|allergies|visits|chief\s+complaint|doctors?|slots?)\b/i;

function genderButtons(): ChatButton[] {
  return [
    { label: 'Male', action: { type: 'SELECT_GENDER', gender: 'Male' } },
    { label: 'Female', action: { type: 'SELECT_GENDER', gender: 'Female' } },
    { label: 'Other', action: { type: 'SELECT_GENDER', gender: 'Other' } },
    { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
  ];
}

function fieldPrompt(expecting: DialogueState['expecting'], reg: RegistrationDraft): RegistrationStepOutput {
  switch (expecting) {
    case 'reg_name':
      return {
        reply: "Please enter the patient's **full name** (first and last name).",
        buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
      };
    case 'reg_dob':
      return {
        reply: `Registering **${reg.firstName} ${reg.lastName}**. Please enter the **date of birth** (e.g. \`12/03/1985\` or \`12 Mar 1985\`), or enter an age.`,
        buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
      };
    case 'reg_gender':
      return {
        reply: `Please select the patient's **gender**:`,
        buttons: genderButtons(),
      };
    case 'reg_phone':
      return {
        reply: `Please enter the patient's **10-digit Indian mobile number** (e.g. \`9876543210\`).`,
        buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
      };
    default:
      return {
        reply: 'Please complete the current registration step or click Cancel.',
        buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
      };
  }
}

async function finalizeOrCheckDuplicate(
  chatUser: ChatUser,
  reg: RegistrationDraft,
  path: AuditPath,
  rawText?: string
): Promise<RegistrationStepOutput> {
  const canonicalRole = normalizeRole(chatUser.role);
  const fullName = `${reg.firstName || ''} ${reg.lastName || ''}`.trim();

  if (!reg.overrideDuplicateConfirmed) {
    const duplicates = await findDuplicatePatients({
      firstName: reg.firstName || '',
      lastName: reg.lastName || '',
      dob: reg.dob || '',
      phone: reg.phone || '',
    });

    if (duplicates.length > 0) {
      const updatedReg: RegistrationDraft = { ...reg, duplicateMatches: duplicates };
      upsertDialogueState(chatUser.id, {
        flow: 'registration',
        expecting: 'reg_dup_confirm',
        registration: updatedReg,
      });

      const lines = duplicates.map(
        (d, i) =>
          `${i + 1}. **${d.name}** — DOB: ${d.dob ? formatDisplayDate(d.dob) : 'N/A'}, Phone: ******${d.phoneLast4}`
      );
      await writeChatAuditLog({
        userId: chatUser.id,
        role: canonicalRole,
        userMessage: rawText || '[registration:duplicate_check]',
        toolName: 'register_patient_duplicate_check',
        toolArgs: { matchCount: duplicates.length, _path: path, _intent: 'REGISTER_PATIENT' },
        status: 'ok',
        path,
        intent: 'REGISTER_PATIENT',
        namesToMask: [fullName, ...duplicates.map((d) => d.name)],
      });

      return {
        reply: `Possible duplicate patient record(s) found:\n${lines.join('\n')}\n\nWould you like to use an existing patient or register anyway?`,
        buttons: [
          ...duplicates.slice(0, 3).map((d) => ({
            label: `Use ${d.name}`,
            action: { type: 'USE_EXISTING_PATIENT', patientId: d.id },
          })),
          { label: 'Register anyway', action: { type: 'REGISTER_ANYWAY' } },
          { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
        ],
      };
    }
  }

  const pendingAction = prepareRegisterPatient({
    userId: chatUser.id,
    firstName: reg.firstName || '',
    lastName: reg.lastName || '',
    dob: reg.dob || '',
    gender: reg.gender || 'Male',
    phone: reg.phone || '',
    overrideDuplicate: Boolean(reg.overrideDuplicateConfirmed),
  });

  upsertDialogueState(chatUser.id, {
    flow: 'registration',
    expecting: 'reg_confirm',
    registration: reg,
  });

  await writeChatAuditLog({
    userId: chatUser.id,
    role: canonicalRole,
    userMessage: rawText || '[registration:prepare]',
    toolName: 'prepare_register_patient',
    toolArgs: {
      actionId: pendingAction.id,
      gender: reg.gender,
      overrideDuplicate: Boolean(reg.overrideDuplicateConfirmed),
      _path: path,
      _intent: 'REGISTER_PATIENT',
    },
    status: 'ok',
    path,
    intent: 'REGISTER_PATIENT',
    namesToMask: [fullName],
  });

  return {
    reply: [
      `Please confirm new patient registration:`,
      `- **Name:** ${fullName}`,
      `- **DOB:** ${formatDisplayDate(reg.dob)}`,
      `- **Gender:** ${reg.gender}`,
      `- **Phone:** ******${(reg.phone || '').slice(-4)}`,
      `\nClick **Confirm** on the card to save, or type \`change phone\` / \`change dob\` / \`change name\` / \`change gender\` to edit.`,
    ].join('\n'),
    pendingAction,
    buttons: [
      { label: 'Change phone', action: { type: 'CHANGE_REG_FIELD', field: 'phone' } },
      { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
    ],
  };
}

export async function startPatientRegistration(
  chatUser: ChatUser,
  path: AuditPath,
  initialName?: string,
  rawText?: string
): Promise<RegistrationStepOutput> {
  const canonicalRole = normalizeRole(chatUser.role);
  if (!PATIENT_REGISTRATION_ROLES.has(canonicalRole)) {
    await writeChatAuditLog({
      userId: chatUser.id,
      role: canonicalRole,
      userMessage: rawText || '[button:START_REGISTRATION]',
      toolName: 'register_patient',
      toolArgs: { _path: path, _intent: 'REGISTER_PATIENT' },
      status: 'denied',
      path,
      intent: 'REGISTER_PATIENT',
      namesToMask: initialName ? [initialName] : [],
    });
    return {
      reply: `Sorry, your role (${canonicalRole}) is not authorized to register patients.`,
      buttons: getMainButtons(canonicalRole),
    };
  }

  const cleaned = (initialName || '').replace(/\s+/g, ' ').trim();
  const nameWords = cleaned.split(/\s+/).filter(Boolean);

  if (nameWords.length >= 2) {
    const firstName = nameWords.slice(0, -1).join(' ');
    const lastName = nameWords[nameWords.length - 1];
    const reg: RegistrationDraft = { firstName, lastName };
    upsertDialogueState(chatUser.id, {
      flow: 'registration',
      expecting: 'reg_dob',
      registration: reg,
      booking: undefined,
      candidateList: undefined,
    });
    await writeChatAuditLog({
      userId: chatUser.id,
      role: canonicalRole,
      userMessage: rawText || '[button:START_REGISTRATION]',
      toolName: 'register_patient_start',
      toolArgs: { step: 'reg_dob', _path: path, _intent: 'REGISTER_PATIENT' },
      status: 'ok',
      path,
      intent: 'REGISTER_PATIENT',
      namesToMask: [cleaned],
    });
    return fieldPrompt('reg_dob', reg);
  }

  const reg: RegistrationDraft = {};
  upsertDialogueState(chatUser.id, {
    flow: 'registration',
    expecting: 'reg_name',
    registration: reg,
    booking: undefined,
    candidateList: undefined,
  });
  await writeChatAuditLog({
    userId: chatUser.id,
    role: canonicalRole,
    userMessage: rawText || '[button:START_REGISTRATION]',
    toolName: 'register_patient_start',
    toolArgs: { step: 'reg_name', _path: path, _intent: 'REGISTER_PATIENT' },
    status: 'ok',
    path,
    intent: 'REGISTER_PATIENT',
    namesToMask: cleaned ? [cleaned] : [],
  });

  return {
    reply:
      nameWords.length === 1
        ? `A single word (**${cleaned}**) is not enough. Please enter the patient's **full name** (first and last name).`
        : `Let's register a new patient. Please enter the patient's **full name** (first and last name).`,
    buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
  };
}

export async function handleRegistrationStep(params: {
  chatUser: ChatUser;
  state: DialogueState;
  rawText?: string;
  action?: Record<string, unknown>;
}): Promise<RegistrationStepOutput> {
  const { chatUser, state, rawText, action } = params;
  const canonicalRole = normalizeRole(chatUser.role);
  const reg: RegistrationDraft = { ...(state.registration || {}) };

  if (!PATIENT_REGISTRATION_ROLES.has(canonicalRole)) {
    clearBookingState(chatUser.id);
    return {
      reply: `Sorry, your role (${canonicalRole}) is not authorized to register patients.`,
      buttons: getMainButtons(canonicalRole),
    };
  }

  // Handle button actions during registration
  if (action) {
    const type = String(action.type || '').toUpperCase();
    if (type === 'CANCEL') {
      clearBookingState(chatUser.id);
      return {
        reply: 'Cancelled. How else can I help you today?',
        buttons: getMainButtons(canonicalRole),
      };
    }
    if (type === 'HELP') {
      return {
        reply: 'You are currently in patient registration. Complete the requested field or click Cancel.',
        buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
      };
    }
    if (type === 'CHANGE_REG_FIELD') {
      const f = String(action.field || 'phone') as RegistrationDraft['editingField'];
      const targetExp = (`reg_${f === 'name' || f === 'dob' || f === 'gender' || f === 'phone' ? f : 'phone'}`) as DialogueState['expecting'];
      reg.editingField = f;
      upsertDialogueState(chatUser.id, { flow: 'registration', expecting: targetExp, registration: reg });
      return fieldPrompt(targetExp, reg);
    }
    if (type === 'SELECT_GENDER') {
      const g = String(action.gender || '');
      if (g !== 'Male' && g !== 'Female' && g !== 'Other') {
        return fieldPrompt('reg_gender', reg);
      }
      reg.gender = g;
      const wasEditing = reg.editingField === 'gender';
      reg.editingField = undefined;
      if (wasEditing && reg.firstName && reg.lastName && reg.dob && reg.phone) {
        return finalizeOrCheckDuplicate(chatUser, reg, 'button');
      }
      upsertDialogueState(chatUser.id, { flow: 'registration', expecting: 'reg_phone', registration: reg });
      return fieldPrompt('reg_phone', reg);
    }
    if (type === 'CONFIRM_AGE_DOB') {
      if (!reg.pendingDobEstimate) {
        return fieldPrompt('reg_dob', reg);
      }
      reg.dob = reg.pendingDobEstimate;
      reg.pendingAgeConfirm = undefined;
      reg.pendingDobEstimate = undefined;
      const wasEditing = reg.editingField === 'dob';
      reg.editingField = undefined;
      if (wasEditing && reg.firstName && reg.lastName && reg.gender && reg.phone) {
        return finalizeOrCheckDuplicate(chatUser, reg, 'button');
      }
      upsertDialogueState(chatUser.id, { flow: 'registration', expecting: 'reg_gender', registration: reg });
      return fieldPrompt('reg_gender', reg);
    }
    if (type === 'USE_EXISTING_PATIENT') {
      const pid = String(action.patientId || '').trim();
      const matched = (reg.duplicateMatches || []).find((d) => d.id === pid);
      if (!matched) {
        return {
          reply: 'That patient option is no longer valid. Please choose from the buttons above or Cancel.',
          buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
        };
      }
      clearBookingState(chatUser.id);
      upsertDialogueState(chatUser.id, { lastPatientId: matched.id, lastPatientName: matched.name });
      const sumRes = await executeTool({
        toolName: 'get_patient_summary',
        args: { patient_id: matched.id },
        user: chatUser,
        userMessage: '[button:USE_EXISTING_PATIENT]',
        path: 'button',
        intent: 'PATIENT_SUMMARY',
        namesToMask: [matched.name],
      });
      if (sumRes.data && typeof sumRes.data === 'object') {
        return formatPatientCard(sumRes.data as Record<string, unknown>, canonicalRole);
      }
      return {
        reply: `Using existing patient **${matched.name}**.`,
        buttons: getMainButtons(canonicalRole),
      };
    }
    if (type === 'REGISTER_ANYWAY') {
      upsertDialogueState(chatUser.id, {
        flow: 'registration',
        expecting: 'reg_dup_confirm',
        registration: reg,
      });
      return {
        reply: 'A possible duplicate record exists. Please confirm once more that you want to create a **new** patient record anyway:',
        buttons: [
          { label: 'Confirm new record', action: { type: 'CONFIRM_DUPLICATE_OVERRIDE' }, variant: 'primary' },
          { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
        ],
      };
    }
    if (type === 'CONFIRM_DUPLICATE_OVERRIDE') {
      reg.overrideDuplicate = true;
      reg.overrideDuplicateConfirmed = true;
      return finalizeOrCheckDuplicate(chatUser, reg, 'button');
    }

    return {
      reply: 'You are currently in patient registration. Please complete the current field or click Cancel before running another action.',
      buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
    };
  }

  // Typed text during registration
  const text = (rawText || '').trim();
  const lower = text.toLowerCase().replace(/\s+/g, ' ');

  // Allow field correction mid-flow: "change phone", "change dob", "change name", "change gender"
  const changeMatch = lower.match(/^(?:change|edit|update)\s+(name|full name|dob|date of birth|gender|phone|mobile)\b/i);
  if (changeMatch) {
    const rawF = changeMatch[1].toLowerCase();
    const field: RegistrationDraft['editingField'] =
      rawF.includes('name') ? 'name' : rawF.includes('dob') || rawF.includes('birth') ? 'dob' : rawF === 'gender' ? 'gender' : 'phone';
    const targetExp = `reg_${field}` as DialogueState['expecting'];
    reg.editingField = field;
    upsertDialogueState(chatUser.id, { flow: 'registration', expecting: targetExp, registration: reg });
    return fieldPrompt(targetExp, reg);
  }

  // Block other commands until registration is completed or cancelled
  if (OTHER_COMMAND_REGEX.test(lower)) {
    return {
      reply: `You are currently in patient registration. A different command cannot run until you finish or cancel registration. Please complete the current step or click Cancel.`,
      buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
    };
  }

  const fullNameForMask = reg.firstName && reg.lastName ? `${reg.firstName} ${reg.lastName}` : '';

  switch (state.expecting) {
    case 'reg_name': {
      const cleaned = text.replace(/[?.!,]+$/g, '').replace(/\s+/g, ' ').trim();
      const words = cleaned.split(/\s+/).filter(Boolean);
      if (words.length < 2) {
        return {
          reply: 'Please enter the patient’s **full name** (both first and last name).',
          buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
        };
      }
      reg.firstName = words.slice(0, -1).join(' ');
      reg.lastName = words[words.length - 1];
      const wasEditing = reg.editingField === 'name';
      reg.editingField = undefined;
      await writeChatAuditLog({
        userId: chatUser.id,
        role: canonicalRole,
        userMessage: text,
        toolName: 'register_patient_step',
        toolArgs: { step: 'reg_name', _path: 'rule', _intent: 'REGISTER_PATIENT' },
        status: 'ok',
        path: 'rule',
        intent: 'REGISTER_PATIENT',
        namesToMask: [cleaned],
      });
      if (wasEditing && reg.dob && reg.gender && reg.phone) {
        return finalizeOrCheckDuplicate(chatUser, reg, 'rule', text);
      }
      upsertDialogueState(chatUser.id, { flow: 'registration', expecting: 'reg_dob', registration: reg });
      return fieldPrompt('reg_dob', reg);
    }

    case 'reg_dob': {
      if (reg.pendingDobEstimate && /^(yes|confirm|ok|correct|y)$/i.test(lower)) {
        reg.dob = reg.pendingDobEstimate;
        reg.pendingAgeConfirm = undefined;
        reg.pendingDobEstimate = undefined;
        const wasEditing = reg.editingField === 'dob';
        reg.editingField = undefined;
        if (wasEditing && reg.firstName && reg.lastName && reg.gender && reg.phone) {
          return finalizeOrCheckDuplicate(chatUser, reg, 'rule', text);
        }
        upsertDialogueState(chatUser.id, { flow: 'registration', expecting: 'reg_gender', registration: reg });
        return fieldPrompt('reg_gender', reg);
      }

      const dobParsed = parseDobIST(text);
      if (dobParsed.error) {
        return {
          reply: `${dobParsed.error} Please enter a valid date of birth (e.g. \`12/03/1985\`).`,
          buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
        };
      }
      if (dobParsed.dob) {
        reg.dob = dobParsed.dob;
        reg.pendingAgeConfirm = undefined;
        reg.pendingDobEstimate = undefined;
        const wasEditing = reg.editingField === 'dob';
        reg.editingField = undefined;
        await writeChatAuditLog({
          userId: chatUser.id,
          role: canonicalRole,
          userMessage: text,
          toolName: 'register_patient_step',
          toolArgs: { step: 'reg_dob', _path: 'rule', _intent: 'REGISTER_PATIENT' },
          status: 'ok',
          path: 'rule',
          intent: 'REGISTER_PATIENT',
          namesToMask: fullNameForMask ? [fullNameForMask] : [],
        });
        if (wasEditing && reg.firstName && reg.lastName && reg.gender && reg.phone) {
          return finalizeOrCheckDuplicate(chatUser, reg, 'rule', text);
        }
        upsertDialogueState(chatUser.id, { flow: 'registration', expecting: 'reg_gender', registration: reg });
        return fieldPrompt('reg_gender', reg);
      }

      const age = parseAgeFromText(text);
      if (age !== null) {
        const est = dobFromAgeIST(age);
        reg.pendingAgeConfirm = age;
        reg.pendingDobEstimate = est;
        upsertDialogueState(chatUser.id, { flow: 'registration', expecting: 'reg_dob', registration: reg });
        return {
          reply: `Age **${age}** gives an estimated date of birth of **${formatDisplayDate(est)}**. Click **Confirm DOB** to use this, or type the exact date of birth (e.g. \`12/03/1985\`).`,
          buttons: [
            { label: `Confirm DOB (${formatDisplayDate(est)})`, action: { type: 'CONFIRM_AGE_DOB' }, variant: 'primary' },
            { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
          ],
        };
      }

      return {
        reply: 'Could not parse date of birth. Please enter a valid date (e.g. `12/03/1985` or `12 Mar 1985`) or an age.',
        buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
      };
    }

    case 'reg_gender': {
      let g: 'Male' | 'Female' | 'Other' | null = null;
      if (/^(male|m)$/i.test(lower)) g = 'Male';
      else if (/^(female|f)$/i.test(lower)) g = 'Female';
      else if (/^(other|o)$/i.test(lower)) g = 'Other';
      if (!g) {
        return {
          reply: 'Please select a valid gender (**Male**, **Female**, or **Other**):',
          buttons: genderButtons(),
        };
      }
      reg.gender = g;
      const wasEditing = reg.editingField === 'gender';
      reg.editingField = undefined;
      if (wasEditing && reg.firstName && reg.lastName && reg.dob && reg.phone) {
        return finalizeOrCheckDuplicate(chatUser, reg, 'rule', text);
      }
      upsertDialogueState(chatUser.id, { flow: 'registration', expecting: 'reg_phone', registration: reg });
      return fieldPrompt('reg_phone', reg);
    }

    case 'reg_phone': {
      const normalized = normalizeIndianMobile(text);
      if (!normalized) {
        return {
          reply: 'Invalid mobile number. Please enter a valid **10-digit Indian mobile number** (starting with 6–9, e.g. `9876543210` or `+91 9876543210`).',
          buttons: [{ label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' }],
        };
      }
      reg.phone = normalized;
      reg.editingField = undefined;
      return finalizeOrCheckDuplicate(chatUser, reg, 'rule', text);
    }

    case 'reg_dup_confirm': {
      if (/^(yes|confirm|register anyway)$/i.test(lower)) {
        reg.overrideDuplicate = true;
        reg.overrideDuplicateConfirmed = true;
        return finalizeOrCheckDuplicate(chatUser, reg, 'rule', text);
      }
      return {
        reply: 'Please click one of the options above (**Use existing patient**, **Register anyway**, or **Cancel**).',
        buttons: [
          { label: 'Register anyway', action: { type: 'REGISTER_ANYWAY' } },
          { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
        ],
      };
    }

    case 'reg_confirm':
    default:
      return {
        reply: 'Please click **Confirm** on the registration card to save, type `change phone` / `change dob` / `change name` / `change gender` to edit, or click **Cancel**.',
        buttons: [
          { label: 'Change phone', action: { type: 'CHANGE_REG_FIELD', field: 'phone' } },
          { label: 'Cancel', action: { type: 'CANCEL' }, variant: 'danger' },
        ],
      };
  }
}

