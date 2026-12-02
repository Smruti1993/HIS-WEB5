/**
 * nlu/dateTimeParser.ts
 *
 * Deterministic date & time parser in Asia/Kolkata (IST) timezone.
 * Supports:
 *  - Dates: "today", "tomorrow", "next Monday".."next Sunday",
 *           "26 Nov", "26 Nov 2026", "26/11", "26-11-2026", "2026-11-26"
 *  - Times: "10am", "4:30pm", "14:30", "10:00", "9 am"
 */

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};

export function getISTNowParts(): { year: number; month: number; day: number; weekday: number; isoDate: string } {
  const now = new Date();
  const isoDate = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
  const [y, m, d] = isoDate.split('-').map(Number);
  const noonUtc = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return { year: y, month: m, day: d, weekday: noonUtc.getUTCDay(), isoDate };
}

function addDaysIST(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function parseDateIST(rawText: string): string | null {
  const text = (rawText || '').trim().toLowerCase();
  if (!text) return null;

  const { year: curYear, weekday: curWeekday, isoDate: today } = getISTNowParts();

  if (/\btoday\b|\baaj\b/.test(text)) {
    return today;
  }

  if (/\btomorrow\b|\btmrw\b|\btmr\b|\bkal\b/.test(text)) {
    return addDaysIST(today, 1);
  }

  // "next Monday" or "this Friday" or standalone weekday
  const weekdayMatch = text.match(/\b(?:next|this|on)?\s*(sunday|sun|monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat)\b/);
  if (weekdayMatch) {
    const targetDay = WEEKDAYS[weekdayMatch[1]];
    let diff = (targetDay - curWeekday + 7) % 7;
    if (diff === 0 || text.includes('next ')) {
      diff = diff === 0 ? 7 : diff;
    }
    return addDaysIST(today, diff);
  }

  // ISO YYYY-MM-DD
  const isoMatch = text.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (isValidCalendarDate(y, m, d)) {
      return `${y}-${pad2(m)}-${pad2(d)}`;
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY or DD/MM
  const slashMatch = text.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](20\d{2}|\d{2}))?\b/);
  if (slashMatch) {
    const d = Number(slashMatch[1]);
    const m = Number(slashMatch[2]);
    let y = curYear;
    if (slashMatch[3]) {
      y = slashMatch[3].length === 2 ? 2000 + Number(slashMatch[3]) : Number(slashMatch[3]);
    }
    if (isValidCalendarDate(y, m, d)) {
      let candidate = `${y}-${pad2(m)}-${pad2(d)}`;
      if (!slashMatch[3] && candidate < today) {
        // If DD/MM already passed this year, roll to next year
        candidate = `${y + 1}-${pad2(m)}-${pad2(d)}`;
      }
      return candidate;
    }
  }

  // "26 Nov" or "26 Nov 2026"
  const monthNameRegex = new RegExp(
    `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${Object.keys(MONTHS).join('|')})(?:\\s+(20\\d{2}))?\\b`
  );
  const mMatch = text.match(monthNameRegex);
  if (mMatch) {
    const d = Number(mMatch[1]);
    const m = MONTHS[mMatch[2]];
    const y = mMatch[3] ? Number(mMatch[3]) : curYear;
    if (isValidCalendarDate(y, m, d)) {
      let candidate = `${y}-${pad2(m)}-${pad2(d)}`;
      if (!mMatch[3] && candidate < today) {
        candidate = `${y + 1}-${pad2(m)}-${pad2(d)}`;
      }
      return candidate;
    }
  }

  return null;
}

export function parseTime24(rawText: string): string | null {
  const text = (rawText || '').trim().toLowerCase();
  if (!text) return null;

  // 12-hour format: "10am", "4:30pm", "4:30 pm", "12pm"
  const ampmMatch = text.match(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\b/);
  if (ampmMatch) {
    let h = Number(ampmMatch[1]);
    const m = ampmMatch[2] ? Number(ampmMatch[2]) : 0;
    const meridiem = ampmMatch[3];
    if (meridiem === 'pm' && h < 12) h += 12;
    if (meridiem === 'am' && h === 12) h = 0;
    return `${pad2(h)}:${pad2(m)}`;
  }

  // 24-hour format: "14:30", "09:00", "9:15"
  const h24Match = text.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (h24Match) {
    const h = Number(h24Match[1]);
    const m = Number(h24Match[2]);
    return `${pad2(h)}:${pad2(m)}`;
  }

  // 4-digit 24-hour military format: "1530", "0930"
  const milMatch = text.match(/\b([01]\d|2[0-3])([0-5]\d)\b/);
  if (milMatch) {
    const h = Number(milMatch[1]);
    const m = Number(milMatch[2]);
    return `${pad2(h)}:${pad2(m)}`;
  }

  // Informal hour without am/pm: "at 4", "4 baje" (clinic hours: 1-7 -> PM, 8-12 -> AM/noon)
  const informalMatch = text.match(/\b(?:at\s+(1[0-2]|0?[1-9])|(1[0-2]|0?[1-9])\s*baje)\b/);
  if (informalMatch) {
    let h = Number(informalMatch[1] || informalMatch[2]);
    if (h >= 1 && h <= 7) h += 12;
    return `${pad2(h)}:00`;
  }

  return null;
}

/**
 * Parse a date of birth (must include a 4-digit year, must not be in the future).
 */
export function parseDobIST(rawText: string): { dob?: string; error?: string } {
  const text = (rawText || '').trim().toLowerCase();
  if (!text) return {};
  const { isoDate: today } = getISTNowParts();

  let candidate: string | null = null;

  // ISO YYYY-MM-DD
  const isoMatch = text.match(/\b((?:19|20)\d{2})-(\d{1,2})-(\d{1,2})\b/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (isValidCalendarDate(y, m, d)) {
      candidate = `${y}-${pad2(m)}-${pad2(d)}`;
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY
  if (!candidate) {
    const slashMatch = text.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-]((?:19|20)\d{2})\b/);
    if (slashMatch) {
      const d = Number(slashMatch[1]);
      const m = Number(slashMatch[2]);
      const y = Number(slashMatch[3]);
      if (isValidCalendarDate(y, m, d)) {
        candidate = `${y}-${pad2(m)}-${pad2(d)}`;
      }
    }
  }

  // "12 Mar 1985" or "12 March 1985"
  if (!candidate) {
    const monthNameRegex = new RegExp(
      `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${Object.keys(MONTHS).join('|')})(?:,|\\s)+((?:19|20)\\d{2})\\b`
    );
    const mMatch = text.match(monthNameRegex);
    if (mMatch) {
      const d = Number(mMatch[1]);
      const m = MONTHS[mMatch[2]];
      const y = Number(mMatch[3]);
      if (isValidCalendarDate(y, m, d)) {
        candidate = `${y}-${pad2(m)}-${pad2(d)}`;
      }
    }
  }

  if (!candidate) return {};
  if (candidate > today) {
    return { error: `Date of birth (${candidate}) cannot be in the future.` };
  }
  return { dob: candidate };
}

export function parseAgeFromText(rawText: string): number | null {
  const text = (rawText || '').trim().toLowerCase();
  const m = text.match(/^(?:age\s*(?:is|:)?\s*)?(\d{1,3})(?:\s*(?:yrs?|years?(?:\s+old)?))?$/);
  if (!m) return null;
  const age = Number(m[1]);
  if (age < 0 || age > 120) return null;
  return age;
}

export function dobFromAgeIST(age: number): string {
  const { year, month, day } = getISTNowParts();
  const birthYear = year - age;
  const safeDay = month === 2 && day === 29 && !isValidCalendarDate(birthYear, 2, 29) ? 28 : day;
  return `${birthYear}-${pad2(month)}-${pad2(safeDay)}`;
}

export function formatDisplayDate(yyyyMmDd?: string | null): string {
  if (!yyyyMmDd || !/^\d{4}-\d{2}-\d{2}$/.test(yyyyMmDd)) return yyyyMmDd || 'N/A';
  const [y, m, d] = yyyyMmDd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

export function formatDisplayTime(hhMm?: string | null): string {
  if (!hhMm || !/^\d{2}:\d{2}/.test(hhMm)) return hhMm || 'N/A';
  const [hStr, mStr] = hhMm.slice(0, 5).split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  const meridiem = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${pad2(m)} ${meridiem}`;
}

