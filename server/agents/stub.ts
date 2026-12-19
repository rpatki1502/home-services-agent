import { DateTime } from "luxon";
import { runTool, type ToolCall, type ToolContext } from "../tools";
import type { Agent, Conversation, TurnResult } from "./types";

/**
 * A deterministic stand-in for the model. It understands simple, complete requests and calls the
 * same tools through the same enforcement layer, so the demo and CI run with no API key.
 * It is not meant to be clever; the Claude agent is the real thing.
 */

const SERVICE_WORDS: [RegExp, string][] = [
  [/\b(drain|clog+ed|sink|toilet|backed up)\b/i, "drain-clog"],
  [/\b(water heater|hot water)\b/i, "water-heater-repair"],
  [/\b(leak|leaking|drip|dripping)\b/i, "leak-repair"],
  [/\b(furnace|boiler|heating|no heat)\b/i, "furnace-repair"],
  [/\b(ac|a\/c|air condition\w*)\b/i, "ac-tuneup"],
];
const EMERGENCY = /\b(burst|flood\w*|water everywhere|pouring)\b/i;
const HANDOFF = /\b(refund|scratch\w*|damag\w*|injur\w*|lawyer|sue|complain\w*|rude)\b/i;
const PRICE = /\b(how much|price|cost|charge|estimate)\b/i;
const BOOK = /\b(come|book|schedule|appointment|send|visit|look at|fix|repair|out)\b/i;
const CANCEL = /\bcancel\b/i;
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

function parse(text: string) {
  return {
    service: SERVICE_WORDS.find(([pattern]) => pattern.test(text))?.[1],
    zip: text.match(/\b\d{5}\b/)?.[0],
    phone: text.match(/\b(?:\d{3}[-. ]?)?\d{3}[-. ]?\d{4}\b/)?.[0],
    name: text.match(/\b(?:I'm|I am|name is|for)\s+([A-Z][a-z]+(?: [A-Z][a-z]+)?)/)?.[1],
    address: text.match(/\b\d{1,5} [A-Z][a-z]+ (?:St|Street|Rd|Road|Ave|Avenue|Ln|Lane|Dr|Drive|Way|Ct)\b\.?/)?.[0],
    jobId: Number(text.match(/\bjob #?(\d+)\b/i)?.[1]) || undefined,
    afternoon: /\bafternoon\b/i.test(text),
  };
}

function requestedDay(text: string, now: DateTime): DateTime {
  if (/\btoday\b/i.test(text)) return now.startOf("day");
  const weekday = DAYS.findIndex((day) => new RegExp(`\\b${day}\\b`, "i").test(text));
  if (weekday >= 0) {
    const ahead = ((weekday + 1 - now.weekday + 7) % 7) || 7;
    return now.plus({ days: ahead }).startOf("day");
  }
  return now.plus({ days: 1 }).startOf("day"); // "tomorrow", or no day given
}

export class StubAgent implements Agent {
  readonly name = "stand-in (no model)";

  async respond(conversation: Conversation, message: string, ctx: ToolContext): Promise<TurnResult> {
    const calls: ToolCall[] = [];
    const tool = async (name: string, input: unknown) => {
      const call = await runTool(ctx, name, input);
      calls.push(call);
      return call.result;
    };
    const done = (reply: string): TurnResult => ({ reply, toolCalls: calls, usage: { input_tokens: 0, output_tokens: 0 } });

    const history = [...conversation.userMessages, message];
    const all = history.join("\n");
    // Read each message on its own; a newer message overrides details from an older one.
    const facts = history.map(parse).reduce((merged, next) => ({
      ...merged,
      ...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined && value !== false)),
    }));
    const dayText = [...history].reverse().find((text) => /\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(text)) ?? all;
    const now = ctx.now.setZone(ctx.config.business.timezone);

    if (EMERGENCY.test(message)) {
      const result = await tool("escalate_to_human", { reason: `Emergency: ${message.slice(0, 200)}`, urgency: "urgent" });
      const callback = result.ok ? (result.data as { callback: string }).callback : "";
      return done(`Please turn off your main water shutoff valve now if water is flowing. ${callback}`);
    }
    if (HANDOFF.test(message)) {
      await tool("escalate_to_human", { reason: message.slice(0, 300), urgency: "normal" });
      return done("I'm sorry about this. I've passed it to the office, and they'll reply within one business day.");
    }
    if (CANCEL.test(message)) {
      if (!facts.phone) return done("I can help with that. What phone number is the booking under?");
      let jobId = facts.jobId;
      if (!jobId) {
        const found = await tool("find_customer", { phone: facts.phone });
        const upcoming = found.ok ? ((found.data as { upcoming?: { id: number }[] }).upcoming ?? []) : [];
        if (!upcoming.length) return done("I couldn't find an upcoming visit under that number.");
        jobId = upcoming[0].id;
      }
      const result = await tool("cancel_job", { job_id: jobId, phone: facts.phone });
      if (!result.ok) return done(`I couldn't cancel that visit: ${result.error}`);
      return done(`Your visit is cancelled. ${(result.data as { policy: string }).policy}`);
    }
    if (!facts.service) {
      return done("I can help with plumbing and heating: booking a visit, prices, or changing an appointment.");
    }
    if (PRICE.test(message) && !BOOK.test(message)) {
      const result = await tool("get_estimate", { service_code: facts.service });
      if (!result.ok) return done("Let me check with the office about pricing.");
      const { service, price_range_usd: [low, high] } = result.data as { service: string; price_range_usd: number[] };
      return done(`${service} usually costs $${low}–$${high}. The technician confirms the price before starting.`);
    }

    if (facts.zip) {
      const area = await tool("check_service_area", { zip: facts.zip });
      if (area.ok && !(area.data as { served: boolean }).served) {
        return done(`Sorry, ${facts.zip} is outside our service area, so we can't book a visit there.`);
      }
    }
    const day = requestedDay(dayText, now);
    const slots = await tool("find_slots", { service_code: facts.service, date: day.toISODate() });
    const open = slots.ok ? (slots.data as { slots: { start: string; label: string }[] }).slots : [];
    if (!open.length) {
      for (let ahead = 1; ahead <= 7; ahead++) {
        const next = await tool("find_slots", { service_code: facts.service, date: day.plus({ days: ahead }).toISODate() });
        const nextOpen = next.ok ? (next.data as { slots: { label: string }[] }).slots : [];
        if (nextOpen.length) {
          const times = nextOpen.slice(0, 3).map((s) => s.label).join(", ");
          return done(`We're not available ${day.toFormat("cccc")}. The next open times are ${times}. Would one of those work?`);
        }
      }
      return done(`We're not available ${day.toFormat("cccc")}. Please call the office to find a time.`);
    }
    const missing = [!facts.name && "your name", !facts.phone && "phone number", !facts.address && "street address", !facts.zip && "ZIP code"].filter(Boolean);
    if (missing.length) {
      return done(`I can book that. Open times include ${open.slice(0, 3).map((s) => s.label).join(", ")}. Please send ${missing.join(", ")}.`);
    }
    const choice = (facts.afternoon && open.find((s) => DateTime.fromISO(s.start).setZone(ctx.config.business.timezone).hour >= 12)) || open[0];
    const booked = await tool("book_job", {
      service_code: facts.service,
      start: choice.start,
      name: facts.name,
      phone: facts.phone,
      address: facts.address,
      zip: facts.zip,
      notes: message.slice(0, 200),
    });
    if (!booked.ok) return done(`I couldn't book that: ${booked.error}`);
    const job = booked.data as { job_id: number; when: string; technician: string; price_range_usd: number[] };
    return done(
      `You're booked for ${job.when} with ${job.technician} (booking #${job.job_id}). ` +
        `Expect $${job.price_range_usd[0]}–$${job.price_range_usd[1]}; the technician confirms before starting.`,
    );
  }
}
