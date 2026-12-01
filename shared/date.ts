import type { SessionStatus } from './types.ts';

export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
export const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

export function kstDay(nowMs: number): string {
  const shifted = new Date(nowMs + KST_OFFSET_MS);
  const year = String(shifted.getUTCFullYear()).padStart(4, '0');
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addDays(day: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) throw new Error(`Invalid YYYY-MM-DD date: ${day}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const shifted = new Date(Date.UTC(year, month - 1, date + days));
  const outYear = String(shifted.getUTCFullYear()).padStart(4, '0');
  const outMonth = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const outDay = String(shifted.getUTCDate()).padStart(2, '0');
  return `${outYear}-${outMonth}-${outDay}`;
}

export function isSessionExpired(
  session: { day: string; status: SessionStatus; lastActivityAt: number },
  nowMs: number,
): boolean {
  if (session.status === 'expired') return true;
  if (session.status === 'completed') return false;
  const today = kstDay(nowMs);
  if (today <= session.day) return false;
  return nowMs - session.lastActivityAt >= SIX_HOURS_MS;
}
