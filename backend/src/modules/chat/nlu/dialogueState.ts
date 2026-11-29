/**
 * nlu/dialogueState.ts
 *
 * Per-user in-memory dialogue state with 30-minute TTL.
 * Tracks what slot the bot is currently expecting, last resolved patient,
 * last candidate list (for button & ordinal validation), and partial booking state.
 */

export type ExpectedSlot = 'patient' | 'doctor' | 'date' | 'slot' | 'confirm' | null;

export interface CandidateOption {
  id: string;
  label: string;
  type: 'patient' | 'doctor' | 'slot';
  value?: string; // e.g. HH:MM for slot
}

export interface BookingDraft {
  patientId?: string;
  patientName?: string;
  doctorId?: string;
  doctorName?: string;
  date?: string; // YYYY-MM-DD
  time?: string; // HH:MM
  availableSlots?: string[];
  startedFromCard?: boolean;
}

export interface DialogueState {
  expecting: ExpectedSlot;
  lastPatientId?: string;
  lastPatientName?: string;
  lastDoctorId?: string;
  lastDoctorName?: string;
  candidateList?: CandidateOption[];
  booking?: BookingDraft;
  updatedAt: number;
}

const STATE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const stateStore = new Map<string, DialogueState>();

export function getDialogueStateStatus(userId: string): {
  state: DialogueState | null;
  expired: boolean;
} {
  const existing = stateStore.get(userId);
  if (!existing) {
    return { state: null, expired: false };
  }
  if (Date.now() - existing.updatedAt > STATE_TTL_MS) {
    stateStore.delete(userId);
    return { state: null, expired: true };
  }
  return { state: existing, expired: false };
}

export function getDialogueState(userId: string): DialogueState | null {
  return getDialogueStateStatus(userId).state;
}

export function upsertDialogueState(
  userId: string,
  patch: Partial<DialogueState>
): DialogueState {
  const current = getDialogueState(userId) || {
    expecting: null,
    updatedAt: Date.now(),
  };
  const next: DialogueState = {
    ...current,
    ...patch,
    updatedAt: Date.now(),
  };
  stateStore.set(userId, next);
  return next;
}

export function clearBookingState(userId: string): void {
  const current = getDialogueState(userId);
  if (!current) return;
  upsertDialogueState(userId, {
    expecting: null,
    booking: undefined,
    candidateList: undefined,
  });
}

export function clearDialogueState(userId: string): void {
  stateStore.delete(userId);
}

export function purgeExpiredDialogueStates(): void {
  const now = Date.now();
  for (const [uid, st] of stateStore.entries()) {
    if (now - st.updatedAt > STATE_TTL_MS) {
      stateStore.delete(uid);
    }
  }
}

