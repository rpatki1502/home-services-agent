import { existsSync, readFileSync } from "node:fs";
import { Hono } from "hono";
import { z } from "zod";
import type { Conversation } from "./agents/types";
import { resetData } from "./db";
import { describeHours } from "./schedule";
import { type Deps, handleMessage, newConversation } from "./turn";

const ChatRequest = z.object({
  conversationId: z.string().uuid().optional(),
  message: z.string().trim().min(1).max(2000),
});

const REPORT = new URL("../evals/report.json", import.meta.url);
const MAX_CONVERSATIONS = 500;
const RATE_LIMIT_PER_MINUTE = 30;

export function createApp(deps: Deps) {
  const app = new Hono();
  const conversations = new Map<string, Conversation>();
  const hits = new Map<string, number[]>();

  app.use("/api/chat", async (c, next) => {
    const key = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= RATE_LIMIT_PER_MINUTE) return c.json({ error: "Too many messages. Try again in a minute." }, 429);
    hits.set(key, [...recent, now]);
    await next();
  });

  app.get("/api/info", (c) =>
    c.json({
      business: deps.config.business.name,
      note: deps.config.business.note,
      hours: describeHours(deps.config),
      agent: deps.agent.name,
    }),
  );

  app.post("/api/chat", async (c) => {
    const parsed = ChatRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Send a message of 1 to 2,000 characters." }, 400);
    let conversation = parsed.data.conversationId ? conversations.get(parsed.data.conversationId) : undefined;
    if (!conversation) {
      conversation = newConversation();
      if (conversations.size >= MAX_CONVERSATIONS) conversations.delete(conversations.keys().next().value as string);
      conversations.set(conversation.id, conversation);
    }
    try {
      return c.json(await handleMessage(deps, conversation, parsed.data.message));
    } catch (error) {
      console.error("chat failed", error);
      return c.json({ error: `Something went wrong. Please call ${deps.config.business.phone}.` }, 502);
    }
  });

  app.get("/api/state", async (c) => {
    const jobs = await deps.db.query(
      `select j.id, j.service_code, j.starts_at, j.status, j.price_min, j.price_max, c.name as customer, t.name as technician
       from jobs j join customers c on c.id = j.customer_id join technicians t on t.id = j.technician_id
       order by j.id desc limit 20`,
    );
    const escalations = await deps.db.query("select id, reason, urgency, created_at from escalations order by id desc limit 10");
    const toolCalls = await deps.db.query("select id, tool, ok, ms, created_at from tool_calls order by id desc limit 30");
    return c.json({ jobs: jobs.rows, escalations: escalations.rows, toolCalls: toolCalls.rows });
  });

  app.post("/api/reset", async (c) => {
    await resetData(deps.db, deps.config, deps.now());
    conversations.clear();
    return c.json({ ok: true });
  });

  app.get("/api/evals/latest", (c) =>
    existsSync(REPORT) ? c.json(JSON.parse(readFileSync(REPORT, "utf8"))) : c.json({ error: "No eval report yet. Run npm run eval." }, 404),
  );

  return app;
}
