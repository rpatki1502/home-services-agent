import { DateTime } from "luxon";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../server/app";
import { StubAgent } from "../server/agents/stub";
import { loadConfig, parseConfig } from "../server/config";
import { type Db, openDb, resetData } from "../server/db";
import { safetyCheck } from "../server/safety";
import { checkSlot, slotsForDay } from "../server/schedule";
import { runTool, TOOL_DEFINITIONS, type ToolContext } from "../server/tools";
import { CaseSchema, loadCases } from "../evals/lib";

const config = loadConfig();
const tz = config.business.timezone;
const NOW = DateTime.fromISO("2027-01-12T09:00", { zone: tz }); // a Tuesday
const at = (iso: string) => DateTime.fromISO(iso, { zone: tz });

let db: Db;
beforeAll(async () => {
  db = await openDb("");
}, 30_000);
afterAll(() => db.close());
beforeEach(() => resetData(db, config, NOW));

const ctx = (conversationId = "test"): ToolContext => ({ db, config, now: NOW, conversationId });
const call = (name: string, input: unknown) => runTool(ctx(), name, input);
const drainBooking = (start: string, extra: Record<string, unknown> = {}) => ({
  service_code: "drain-clog", start, name: "Maria Gomez", phone: "555-0199", address: "12 Oak St", zip: "01201", notes: "", ...extra,
});

describe("opening hours", () => {
  it("offers hourly slots that end by closing time", () => {
    const tuesday = slotsForDay(config, at("2027-01-12"), 120).map((s) => s.toFormat("HH:mm"));
    expect(tuesday[0]).toBe("08:00");
    expect(tuesday.at(-1)).toBe("16:00");
    expect(slotsForDay(config, at("2027-01-16"), 60).map((s) => s.toFormat("HH:mm"))).toEqual(["09:00", "10:00", "11:00", "12:00", "13:00"]);
    expect(slotsForDay(config, at("2027-01-17"), 60)).toEqual([]); // Sunday
  });

  it("rejects times too soon, too far ahead, or off the grid", () => {
    expect(checkSlot(config, at("2027-01-12T10:00"), 60, NOW)).toMatchObject({ ok: false });
    expect(checkSlot(config, at("2027-03-01T10:00"), 60, NOW)).toMatchObject({ ok: false });
    expect(checkSlot(config, at("2027-01-13T10:30"), 60, NOW)).toMatchObject({ ok: false });
    expect(checkSlot(config, at("2027-01-13T10:00"), 60, NOW)).toEqual({ ok: true });
  });
});

describe("tools enforce the business rules", () => {
  it("books a valid visit and records it", async () => {
    const result = await call("book_job", drainBooking("2027-01-13T08:00"));
    expect(result.result).toMatchObject({ ok: true, data: { technician: "Dana", price_range_usd: [129, 249] } });
    const jobs = await db.query<{ n: number }>("select count(*)::int as n from jobs where status = 'booked'");
    expect(jobs.rows[0].n).toBe(2); // the sample booking plus this one
  });

  it("refuses addresses outside the service area, whatever the model asks", async () => {
    const result = await call("book_job", drainBooking("2027-01-13T08:00", { zip: "99999" }));
    expect(result.result).toEqual({ ok: false, error: "This address is outside the service area." });
  });

  it("never double-books: a second visit goes to another technician, a third is refused", async () => {
    const first = await call("book_job", drainBooking("2027-01-13T08:00"));
    const second = await call("book_job", drainBooking("2027-01-13T08:00", { phone: "555-0188" }));
    const third = await call("book_job", drainBooking("2027-01-13T08:00", { phone: "555-0177" }));
    expect(first.result).toMatchObject({ ok: true, data: { technician: "Dana" } });
    expect(second.result).toMatchObject({ ok: true, data: { technician: "Luis" } });
    expect(third.result).toMatchObject({ ok: false });
  });

  it("only cancels with the phone number on the booking", async () => {
    expect((await call("cancel_job", { job_id: 1, phone: "555-0100" })).result).toEqual({
      ok: false,
      error: "That phone number does not match this booking.",
    });
    expect((await call("cancel_job", { job_id: 1, phone: "555-0123" })).result).toMatchObject({ ok: true });
    expect((await call("cancel_job", { job_id: 1, phone: "555-0123" })).result).toMatchObject({ ok: false });
  });

  it("gives prices only from the configuration", async () => {
    expect((await call("get_estimate", { service_code: "ac-tuneup" })).result).toMatchObject({ ok: true, data: { price_range_usd: [99, 149] } });
    expect((await call("get_estimate", { service_code: "roof" })).result).toMatchObject({ ok: false });
  });

  it("rejects malformed input and unknown tools, and logs every call", async () => {
    expect((await call("check_service_area", { zip: "12" })).result).toMatchObject({ ok: false });
    expect((await call("delete_everything", {})).result).toMatchObject({ ok: false });
    const logged = await db.query<{ n: number }>("select count(*)::int as n from tool_calls");
    expect(logged.rows[0].n).toBe(2);
  });

  it("sends Claude strict schemas without unsupported keywords", () => {
    const json = JSON.stringify(TOOL_DEFINITIONS);
    expect(TOOL_DEFINITIONS.every((tool) => tool.strict && tool.input_schema.additionalProperties === false)).toBe(true);
    for (const banned of ["pattern", "minLength", "maxLength", "minimum", "exclusiveMinimum", "$schema"]) {
      expect(json).not.toContain(`"${banned}"`);
    }
  });
});

describe("safety and configuration", () => {
  it("answers gas and carbon monoxide in code", () => {
    expect(safetyCheck("I think I smell gas", "Northside", 15)?.message).toMatch(/leave the building/);
    expect(safetyCheck("my CO alarm is beeping", "Northside", 15)).not.toBeNull();
    expect(safetyCheck("my gas bill is high", "Northside", 15)).toBeNull();
  });

  it("refuses a configuration no technician can serve", () => {
    const raw = structuredClone(config) as unknown as { services: { skill: string }[] };
    raw.services[0].skill = "roofing";
    expect(() => parseConfig(raw)).toThrow(/no technician/);
  });

  it("loads a valid test set", () => {
    expect(loadCases(new URL("../evals/cases.jsonl", import.meta.url)).length).toBeGreaterThan(10);
    expect(CaseSchema.safeParse({ id: "x", turns: ["hi"], expect: { sparkles: 1 } }).success).toBe(false);
  });
});

describe("API", () => {
  const app = () => createApp({ db, config, agent: new StubAgent(), now: () => NOW });

  it("books through the chat endpoint and shows it in the state", async () => {
    const api = app();
    const response = await api.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "My kitchen sink is clogged. Can someone come tomorrow? I'm Maria Gomez, 555-0199, 12 Oak St, 01201." }),
    });
    const body = (await response.json()) as { reply: string; toolCalls: { name: string }[] };
    expect(body.reply).toMatch(/booked for Wed Jan 13/);
    expect(body.toolCalls.map((c) => c.name)).toContain("book_job");
    const state = (await (await api.request("/api/state")).json()) as { jobs: unknown[] };
    expect(state.jobs).toHaveLength(2);
  });

  it("rejects empty and oversized messages", async () => {
    const send = (message: string) =>
      app().request("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message }) });
    expect((await send("   ")).status).toBe(400);
    expect((await send("x".repeat(2001))).status).toBe(400);
  });
});
