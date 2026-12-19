import { serve } from "@hono/node-server";
import { DateTime } from "luxon";
import { ClaudeAgent } from "./agents/claude";
import { StubAgent } from "./agents/stub";
import type { Agent } from "./agents/types";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { openDb, resetData } from "./db";

const config = loadConfig();
const db = await openDb();
const now = () => DateTime.now();
if (!process.env.DATABASE_URL) await resetData(db, config, now());

// AGENT=claude uses the Claude API (credentials from `ant auth login` or ANTHROPIC_API_KEY).
const agent: Agent = process.env.AGENT === "claude" ? new ClaudeAgent() : new StubAgent();
// API_PORT, not PORT: dev tools often set PORT for the web server, and the two must not collide.
const port = Number(process.env.API_PORT ?? 8787);

serve({ fetch: createApp({ db, config, agent, now }).fetch, port }, () => {
  console.log(`${config.business.name}: API on http://localhost:${port} with the ${agent.name} agent`);
});
