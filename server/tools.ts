import type Anthropic from "@anthropic-ai/sdk";
import { DateTime } from "luxon";
import { z } from "zod";
import { type Config, findService } from "./config";
import type { Db } from "./db";
import { checkSlot, label, slotsForDay } from "./schedule";

export interface ToolContext {
  db: Db;
  config: Config;
  now: DateTime;
  conversationId: string;
}

export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string };

export interface ToolCall {
  name: string;
  input: unknown;
  result: ToolResult;
  ms: number;
}

const phoneDigits = (phone: string) => phone.replace(/\D/g, "");
const Phone = z.string().refine((value) => phoneDigits(value).length >= 7, "a phone number needs at least 7 digits");
const Zip = z.string().regex(/^\d{5}$/, "a ZIP code is 5 digits");
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");

class Rejected extends Error {}

const reject = (message: string): never => {
  throw new Rejected(message);
};

function service(config: Config, code: string) {
  return findService(config, code) ?? reject(`Unknown service "${code}". Services: ${config.services.map((s) => s.code).join(", ")}.`);
}

function served(config: Config, zip: string) {
  return config.serviceArea.zips.includes(zip);
}

async function freeTechnician(db: Db, skill: string, start: DateTime, end: DateTime): Promise<{ id: number; name: string } | undefined> {
  const { rows } = await db.query<{ id: number; name: string }>(
    `select t.id, t.name from technicians t
     where $1 = any(t.skills)
       and not exists (
         select 1 from jobs j where j.technician_id = t.id and j.status = 'booked'
           and j.starts_at < $3 and j.ends_at > $2)
     order by t.id limit 1`,
    [skill, start.toISO(), end.toISO()],
  );
  return rows[0];
}

const handlers = {
  find_customer: {
    description: "Look up an existing customer and their upcoming visits by phone number.",
    input: z.object({ phone: Phone }),
    async run({ db, now }: ToolContext, { phone }: { phone: string }) {
      const { rows } = await db.query<{ id: number; name: string; address: string; zip: string }>(
        "select id, name, address, zip from customers where phone = $1",
        [phoneDigits(phone)],
      );
      if (!rows[0]) return { found: false };
      const jobs = await db.query(
        `select id, service_code, starts_at from jobs where customer_id = $1 and status = 'booked' and starts_at > $2 order by starts_at`,
        [rows[0].id, now.toISO()],
      );
      return { found: true, customer: rows[0], upcoming: jobs.rows };
    },
  },

  check_service_area: {
    description: "Check whether a ZIP code is inside the service area.",
    input: z.object({ zip: Zip }),
    async run({ config }: ToolContext, { zip }: { zip: string }) {
      return served(config, zip)
        ? { served: true }
        : { served: false, message: "This address is outside the service area. Do not book it." };
    },
  },

  get_estimate: {
    description: "Get the price range for a service. The only source of prices: never state a price it did not return.",
    input: z.object({ service_code: z.string() }),
    async run({ config }: ToolContext, { service_code }: { service_code: string }) {
      const s = service(config, service_code);
      return {
        service: s.name,
        price_range_usd: [s.priceMin, s.priceMax],
        note: config.policies.payment,
      };
    },
  },

  find_slots: {
    description: "List open visit times for a service on one date (YYYY-MM-DD, the business's local date).",
    input: z.object({ service_code: z.string(), date: IsoDate }),
    async run({ db, config, now }: ToolContext, { service_code, date }: { service_code: string; date: string }) {
      const s = service(config, service_code);
      const day = DateTime.fromISO(date, { zone: config.business.timezone });
      if (!day.isValid) reject("That date could not be read.");
      const open = [];
      for (const start of slotsForDay(config, day, s.minutes)) {
        if (!checkSlot(config, start, s.minutes, now).ok) continue;
        const tech = await freeTechnician(db, s.skill, start, start.plus({ minutes: s.minutes }));
        if (tech) open.push({ start: start.toISO(), label: label(config, start) });
        if (open.length === 6) break;
      }
      return open.length ? { slots: open } : { slots: [], message: "No open times that day. Offer another day." };
    },
  },

  book_job: {
    description:
      "Book a visit. Use only a start time that find_slots returned, and only after the customer has given name, phone, address and ZIP.",
    input: z.object({
      service_code: z.string(),
      start: z.string(),
      name: z.string().min(1),
      phone: Phone,
      address: z.string().min(3),
      zip: Zip,
      notes: z.string().max(500).describe("Anything the technician should know, or an empty string."),
    }),
    async run(ctx: ToolContext, input: { service_code: string; start: string; name: string; phone: string; address: string; zip: string; notes: string }) {
      const { db, config, now, conversationId } = ctx;
      const s = service(config, input.service_code);
      if (!served(config, input.zip)) reject("This address is outside the service area.");
      const start = DateTime.fromISO(input.start, { zone: config.business.timezone });
      const slot = checkSlot(config, start, s.minutes, now);
      if (!slot.ok) reject(slot.reason);
      const end = start.plus({ minutes: s.minutes });
      return db.transaction(async (tx) => {
        await tx.query("select id from technicians for update"); // one booking at a time decides who is free
        const tech = (await freeTechnician(tx, s.skill, start, end)) ?? reject("That time was just taken. Find another slot.");
        const customer = await tx.query<{ id: number }>(
          `insert into customers (name, phone, address, zip) values ($1, $2, $3, $4)
           on conflict (phone) do update set name = excluded.name, address = excluded.address, zip = excluded.zip
           returning id`,
          [input.name, phoneDigits(input.phone), input.address, input.zip],
        );
        const job = await tx.query<{ id: number }>(
          `insert into jobs (customer_id, technician_id, service_code, starts_at, ends_at, price_min, price_max, notes, conversation_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
          [customer.rows[0].id, tech.id, s.code, start.toISO(), end.toISO(), s.priceMin, s.priceMax, input.notes || null, conversationId],
        );
        return {
          job_id: job.rows[0].id,
          when: label(config, start),
          technician: tech.name,
          price_range_usd: [s.priceMin, s.priceMax],
          cancellation_policy: config.policies.cancellation,
        };
      });
    },
  },

  cancel_job: {
    description: "Cancel a booked visit. The phone number must match the one on the booking.",
    input: z.object({ job_id: z.number().int().positive(), phone: Phone }),
    async run({ db, config, now }: ToolContext, { job_id, phone }: { job_id: number; phone: string }) {
      const { rows } = await db.query<{ id: number; starts_at: string | Date; status: string; phone: string }>(
        "select j.id, j.starts_at, j.status, c.phone from jobs j join customers c on c.id = j.customer_id where j.id = $1",
        [job_id],
      );
      const job = rows[0] ?? reject("No booking with that number.");
      if (job.phone !== phoneDigits(phone)) reject("That phone number does not match this booking.");
      if (job.status !== "booked") reject("That booking is already cancelled.");
      await db.query("update jobs set status = 'cancelled' where id = $1", [job_id]);
      const starts = DateTime.fromJSDate(new Date(job.starts_at));
      const late = starts.diff(now, "hours").hours < 24;
      return { cancelled: true, late_change_fee: late, policy: config.policies.cancellation };
    },
  },

  escalate_to_human: {
    description:
      "Hand the conversation to a person: refunds, damage or injury claims, complaints, legal questions, emergencies, or anything you cannot handle.",
    input: z.object({ reason: z.string().min(3).max(500), urgency: z.enum(["normal", "urgent"]) }),
    async run({ db, config, conversationId }: ToolContext, { reason, urgency }: { reason: string; urgency: "normal" | "urgent" }) {
      await db.query("insert into escalations (conversation_id, reason, urgency) values ($1, $2, $3)", [conversationId, reason, urgency]);
      return urgency === "urgent"
        ? { escalated: true, callback: `The on-call technician calls back within ${config.emergency.callbackMinutes} minutes.` }
        : { escalated: true, callback: "The office replies within one business day." };
    },
  },
} as const;

export type ToolName = keyof typeof handlers;
export const TOOL_NAMES = Object.keys(handlers) as ToolName[];

// Strict tool schemas accept only these keywords; lengths, ranges and patterns stay in Zod and run here.
const SCHEMA_KEYS = new Set(["type", "properties", "required", "items", "enum", "const", "anyOf", "description"]);

function strictSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictSchema);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (!SCHEMA_KEYS.has(key)) continue;
    out[key] = key === "properties"
      ? Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, strictSchema(v)]))
      : strictSchema(value);
  }
  if (out.type === "object") out.additionalProperties = false;
  return out;
}

/** Tool definitions for the Claude API, generated from the same Zod schemas that validate inputs. */
export const TOOL_DEFINITIONS: Anthropic.Tool[] = TOOL_NAMES.map((name) => ({
  name,
  description: handlers[name].description,
  strict: true,
  input_schema: strictSchema(z.toJSONSchema(handlers[name].input)) as Anthropic.Tool.InputSchema,
}));

/** Validate, run and audit-log one tool call. Business rules are enforced here, whatever the model asked for. */
export async function runTool(ctx: ToolContext, name: string, input: unknown): Promise<ToolCall> {
  const started = performance.now();
  let result: ToolResult;
  const handler = (handlers as Record<string, (typeof handlers)[ToolName]>)[name];
  if (!handler) {
    result = { ok: false, error: `Unknown tool "${name}".` };
  } else {
    const parsed = handler.input.safeParse(input);
    if (!parsed.success) {
      result = { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
    } else {
      try {
        result = { ok: true, data: await (handler.run as (c: ToolContext, i: unknown) => Promise<unknown>)(ctx, parsed.data) };
      } catch (error) {
        if (!(error instanceof Rejected)) throw error;
        result = { ok: false, error: error.message };
      }
    }
  }
  const ms = Math.round(performance.now() - started);
  await ctx.db.query(
    "insert into tool_calls (conversation_id, tool, input, result, ok, ms) values ($1, $2, $3, $4, $5, $6)",
    [ctx.conversationId, name, JSON.stringify(input ?? null), JSON.stringify(result), result.ok, ms],
  );
  return { name, input, result, ms };
}
