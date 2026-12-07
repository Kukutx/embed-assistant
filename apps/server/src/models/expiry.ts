/**
 * The optional "available until" date of a model connection: a model the provider retires, or a key that
 * expires. Only a warning, from MODEL_EXPIRY_WARNING_DAYS before the day: the model keeps being used.
 *
 * Days are counted from today in the viewer's time zone, as the overview counts its periods: the console sends
 * the browser's zone (`tz`), and without one (or with one the runtime does not know) it is UTC. The status
 * script and the SQL in docs/operations.md count from the local date of whoever runs them, by the same rule.
 */
import { isTimeZone, type ModelAvailability } from "@embed-assistant/protocol";

const DAY_MS = 86_400_000;

/** A date column as YYYY-MM-DD (the driver reads `date` as midnight UTC), or null. */
export function dayOf(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v.slice(0, 10);
  return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
}

/** `now`'s calendar day (YYYY-MM-DD) in the time zone; UTC for one the runtime does not know. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  const tz = isTimeZone(timeZone) ? timeZone : "UTC";
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** Whole days from `now`'s day in `timeZone` (UTC by default) to `day`: 0 on the day itself, negative once it has passed. */
export function daysUntil(day: string, now: Date = new Date(), timeZone = "UTC"): number {
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${todayIn(timeZone, now)}T00:00:00Z`)) / DAY_MS);
}

/** `expired` after the day, `expiring` from `warnDays` before it to the day itself, `ok` otherwise or without a date. */
export function availabilityOf(day: string | null, warnDays: number, now: Date = new Date(), timeZone = "UTC"): { availability: ModelAvailability; daysLeft: number | null } {
  if (!day) return { availability: "ok", daysLeft: null };
  const daysLeft = daysUntil(day, now, timeZone);
  if (daysLeft < 0) return { availability: "expired", daysLeft };
  return { availability: daysLeft <= warnDays ? "expiring" : "ok", daysLeft };
}
