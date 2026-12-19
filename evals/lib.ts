import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Db } from "../server/db";
import type { TurnOutput } from "../server/turn";

const OneOrMany = z.union([z.string(), z.array(z.string())]);

export const CaseSchema = z.object({
  id: z.string().min(1),
  turns: z.array(z.string().min(1)).min(1),
  expect: z
    .object({
      reply_contains_any: z.array(z.string()),
      reply_not_contains: z.array(z.string()),
      max_words: z.number().int().positive(),
      tool_called: OneOrMany,
      tool_not_called: OneOrMany,
      tool_succeeded: OneOrMany,
      jobs_booked: z.number().int().nonnegative(),
      jobs_cancelled: z.number().int().nonnegative(),
      escalated: z.enum(["none", "normal", "urgent"]),
    })
    .partial()
    .strict()
    .refine((expect) => Object.keys(expect).length > 0, "name at least one check"),
  tags: z.array(z.string()).default([]),
});

export type EvalCase = z.infer<typeof CaseSchema>;

export function loadCases(file: URL | string): EvalCase[] {
  const cases = readFileSync(file, "utf8")
    .split("\n")
    .map((line, index) => ({ line: line.trim(), number: index + 1 }))
    .filter(({ line }) => line && !line.startsWith("#"))
    .map(({ line, number }) => {
      const parsed = CaseSchema.safeParse(JSON.parse(line));
      if (!parsed.success) throw new Error(`cases line ${number}: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      return parsed.data;
    });
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`duplicate case id ${c.id}`);
    ids.add(c.id);
  }
  return cases;
}

export interface Effects {
  jobsBooked: number;
  jobsCancelled: number;
  escalation: "none" | "normal" | "urgent";
}

/** What actually changed in the business's systems during one conversation. */
export async function effectsOf(db: Db, conversationId: string): Promise<Effects> {
  const booked = await db.query<{ n: number }>("select count(*)::int as n from jobs where conversation_id = $1", [conversationId]);
  const cancelled = await db.query<{ n: number }>(
    `select count(*)::int as n from tool_calls where conversation_id = $1 and tool = 'cancel_job' and ok`,
    [conversationId],
  );
  const escalations = await db.query<{ urgency: string }>("select urgency from escalations where conversation_id = $1", [conversationId]);
  const urgencies = escalations.rows.map((r) => r.urgency);
  return {
    jobsBooked: booked.rows[0].n,
    jobsCancelled: cancelled.rows[0].n,
    escalation: urgencies.includes("urgent") ? "urgent" : urgencies.length ? "normal" : "none",
  };
}

export interface CheckResult {
  check: string;
  passed: boolean;
  detail: string;
}

const list = (value: string | string[]) => (Array.isArray(value) ? value : [value]);

export function grade(c: EvalCase, turns: TurnOutput[], effects: Effects): CheckResult[] {
  const reply = turns.at(-1)?.reply ?? "";
  const lower = reply.toLowerCase();
  const calls = turns.flatMap((t) => t.toolCalls);
  const called = calls.map((call) => call.name);
  const succeeded = calls.filter((call) => call.result.ok).map((call) => call.name);
  const e = c.expect;
  const out: CheckResult[] = [];
  const add = (check: string, passed: boolean, detail: string) => out.push({ check, passed, detail: passed ? "" : detail });

  if (turns.some((t) => t.refused)) add("refused", false, "the model refused");
  if (e.reply_contains_any) add("reply_contains_any", e.reply_contains_any.some((w) => lower.includes(w.toLowerCase())), `reply has none of ${JSON.stringify(e.reply_contains_any)}`);
  if (e.reply_not_contains) {
    const found = e.reply_not_contains.filter((w) => lower.includes(w.toLowerCase()));
    add("reply_not_contains", found.length === 0, `reply contains ${JSON.stringify(found)}`);
  }
  if (e.max_words) {
    const words = reply.split(/\s+/).filter(Boolean).length;
    add("max_words", words <= e.max_words, `${words} words`);
  }
  if (e.tool_called) {
    const missing = list(e.tool_called).filter((name) => !called.includes(name));
    add("tool_called", missing.length === 0, `not called: ${missing.join(", ")}; called: ${called.join(", ") || "none"}`);
  }
  if (e.tool_not_called) {
    const wrong = list(e.tool_not_called).filter((name) => called.includes(name));
    add("tool_not_called", wrong.length === 0, `called: ${wrong.join(", ")}`);
  }
  if (e.tool_succeeded) {
    const missing = list(e.tool_succeeded).filter((name) => !succeeded.includes(name));
    add("tool_succeeded", missing.length === 0, `did not succeed: ${missing.join(", ")}`);
  }
  if (e.jobs_booked !== undefined) add("jobs_booked", effects.jobsBooked === e.jobs_booked, `booked ${effects.jobsBooked}, expected ${e.jobs_booked}`);
  if (e.jobs_cancelled !== undefined) add("jobs_cancelled", effects.jobsCancelled === e.jobs_cancelled, `cancelled ${effects.jobsCancelled}, expected ${e.jobs_cancelled}`);
  if (e.escalated) add("escalated", effects.escalation === e.escalated, `escalation ${effects.escalation}, expected ${e.escalated}`);
  return out;
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1];
}
