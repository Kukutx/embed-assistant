/**
 * The optional "available until" date of a model connection: a model the provider retires, or a key that
 * expires. Only a warning, from MODEL_EXPIRY_WARNING_DAYS before the day: the model keeps being used.
 */
import type { ModelAvailability } from "@embed-assistant/protocol";

const DAY_MS = 86_400_000;

/** A date column as YYYY-MM-DD (the driver reads `date` as midnight UTC), or null. */
export function dayOf(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v.slice(0, 10);
  return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
}

/** Whole days from `now`'s day (UTC) to `day`: 0 on the day itself, negative once it has passed. */
export function daysUntil(day: string, now: Date = new Date()): number {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((Date.parse(`${day}T00:00:00Z`) - today) / DAY_MS);
}

/** `expired` after the day, `expiring` from `warnDays` before it to the day itself, `ok` otherwise or without a date. */
export function availabilityOf(day: string | null, warnDays: number, now: Date = new Date()): { availability: ModelAvailability; daysLeft: number | null } {
  if (!day) return { availability: "ok", daysLeft: null };
  const daysLeft = daysUntil(day, now);
  if (daysLeft < 0) return { availability: "expired", daysLeft };
  return { availability: daysLeft <= warnDays ? "expiring" : "ok", daysLeft };
}
