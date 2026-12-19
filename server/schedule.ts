import { DateTime } from "luxon";
import type { Config } from "./config";

/** Start times on one local day that fit a visit of `minutes` inside opening hours. */
export function slotsForDay(config: Config, day: DateTime, minutes: number): DateTime[] {
  const local = day.setZone(config.business.timezone).startOf("day");
  const hours = config.hours.find((h) => h.days.includes(local.weekday));
  if (!hours) return [];
  const at = (hhmm: string) => {
    const [hour, minute] = hhmm.split(":").map(Number);
    return local.set({ hour, minute });
  };
  const slots: DateTime[] = [];
  const close = at(hours.close);
  for (let start = at(hours.open); start.plus({ minutes }) <= close; ) {
    slots.push(start);
    start = start.plus({ minutes: config.booking.slotStepMinutes });
  }
  return slots;
}

/** Whether `start` is a bookable slot: on the grid, inside hours, far enough ahead, not too far. */
export function checkSlot(
  config: Config,
  start: DateTime,
  minutes: number,
  now: DateTime,
): { ok: true } | { ok: false; reason: string } {
  if (!start.isValid) return { ok: false, reason: "That time could not be read." };
  if (start < now.plus({ hours: config.booking.minLeadHours })) {
    return { ok: false, reason: `Visits must be booked at least ${config.booking.minLeadHours} hours ahead.` };
  }
  if (start > now.plus({ days: config.booking.maxDaysAhead })) {
    return { ok: false, reason: `Visits can be booked up to ${config.booking.maxDaysAhead} days ahead.` };
  }
  const valid = slotsForDay(config, start, minutes).some((slot) => slot.toMillis() === start.toMillis());
  return valid ? { ok: true } : { ok: false, reason: "That time is outside opening hours." };
}

export function isOpenNow(config: Config, now: DateTime): boolean {
  const local = now.setZone(config.business.timezone);
  const hours = config.hours.find((h) => h.days.includes(local.weekday));
  if (!hours) return false;
  const time = local.toFormat("HH:mm");
  return time >= hours.open && time < hours.close;
}

export function describeHours(config: Config): string {
  const names = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  return config.hours
    .map((h) => {
      const days = h.days.length > 1 ? `${names[h.days[0]]}–${names[h.days.at(-1) ?? 0]}` : names[h.days[0]];
      return `${days} ${h.open}–${h.close}`;
    })
    .join(", ");
}

export function label(config: Config, time: DateTime): string {
  return time.setZone(config.business.timezone).toFormat("ccc LLL d, h:mm a");
}
