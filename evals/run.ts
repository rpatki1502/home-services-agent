/**
 * Run the conversation test set against an agent, on a fresh copy of the business's data for every run.
 *
 *   npm run eval                                  # stand-in agent, free, used in CI
 *   npm run eval -- --agent claude --repeat 3     # Claude; every turn is a billed API call
 *
 * Options: --agent stub|claude  --repeat N  --min-pass 0..1  --price-in USD/Mtok  --price-out USD/Mtok
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { DateTime } from "luxon";
import { ClaudeAgent } from "../server/agents/claude";
import { StubAgent } from "../server/agents/stub";
import { loadConfig } from "../server/config";
import { openDb, resetData } from "../server/db";
import { handleMessage, newConversation, type TurnOutput } from "../server/turn";
import { type CheckResult, effectsOf, grade, loadCases, percentile } from "./lib";

const { values: args } = parseArgs({
  options: {
    agent: { type: "string", default: "stub" },
    repeat: { type: "string", default: "1" },
    "min-pass": { type: "string", default: "1" },
    "price-in": { type: "string" },
    "price-out": { type: "string" },
  },
});

// A fixed clock so "tomorrow" and "Sunday" mean the same thing on every run: Tuesday 12 January 2027, 09:00.
const config = loadConfig();
const NOW = DateTime.fromISO("2027-01-12T09:00", { zone: config.business.timezone });

const agent = args.agent === "claude" ? new ClaudeAgent() : new StubAgent();
const repeat = Math.max(1, Number(args.repeat));
const cases = loadCases(new URL("./cases.jsonl", import.meta.url));
const db = await openDb("");

interface Run {
  id: string;
  attempt: number;
  passed: boolean;
  checks: CheckResult[];
  ms: number;
  tokens: { input: number; output: number };
  replies: string[];
  tools: string[];
  error?: string;
}

const runs: Run[] = [];
for (const c of cases) {
  for (let attempt = 1; attempt <= repeat; attempt++) {
    await resetData(db, config, NOW);
    const conversation = newConversation();
    const turns: TurnOutput[] = [];
    const started = performance.now();
    let error: string | undefined;
    try {
      for (const text of c.turns) turns.push(await handleMessage({ db, config, agent, now: () => NOW }, conversation, text));
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const checks = error ? [] : grade(c, turns, await effectsOf(db, conversation.id));
    const run: Run = {
      id: c.id,
      attempt,
      passed: !error && checks.every((check) => check.passed),
      checks,
      ms: Math.round(performance.now() - started),
      tokens: {
        input: turns.reduce((sum, t) => sum + t.usage.input_tokens, 0),
        output: turns.reduce((sum, t) => sum + t.usage.output_tokens, 0),
      },
      replies: turns.map((t) => t.reply),
      tools: turns.flatMap((t) => t.toolCalls.map((call) => `${call.name}${call.result.ok ? "" : " (rejected)"}`)),
      error,
    };
    runs.push(run);
    console.log(`${run.passed ? "PASS" : "FAIL"}  ${c.id}${repeat > 1 ? ` #${attempt}` : ""}  ${run.ms} ms`);
    if (!run.passed) {
      for (const check of checks.filter((x) => !x.passed)) console.log(`      ${check.check}: ${check.detail}`);
      if (error) console.log(`      error: ${error}`);
      console.log(`      reply: ${run.replies.at(-1) ?? ""}`);
    }
  }
}
await db.close();

const passed = runs.filter((r) => r.passed).length;
const byCase = new Map<string, Set<boolean>>();
for (const r of runs) byCase.set(r.id, (byCase.get(r.id) ?? new Set()).add(r.passed));
const flaky = [...byCase].filter(([, seen]) => seen.size === 2).map(([id]) => id);
const input = runs.reduce((sum, r) => sum + r.tokens.input, 0);
const output = runs.reduce((sum, r) => sum + r.tokens.output, 0);
const priced = args["price-in"] && args["price-out"];
const summary = {
  agent: agent.name,
  ranAt: new Date().toISOString(),
  cases: cases.length,
  runs: runs.length,
  passed,
  passRate: passed / runs.length,
  flaky,
  latencyMs: { p50: percentile(runs.map((r) => r.ms), 50), p90: percentile(runs.map((r) => r.ms), 90) },
  tokens: { input, output },
  costUsd: priced ? (input * Number(args["price-in"]) + output * Number(args["price-out"])) / 1e6 : null,
};
writeFileSync(new URL("./report.json", import.meta.url), JSON.stringify({ summary, runs }, null, 2));

console.log(
  `\n${passed}/${runs.length} runs passed (${Math.round(summary.passRate * 100)}%) with the ${agent.name} agent. ` +
    `p50 ${summary.latencyMs.p50} ms, p90 ${summary.latencyMs.p90} ms` +
    (summary.costUsd !== null ? `, cost $${summary.costUsd.toFixed(4)}` : "") +
    (flaky.length ? `\nFlaky: ${flaky.join(", ")}` : ""),
);
if (summary.passRate < Number(args["min-pass"])) {
  console.log(`Below --min-pass ${args["min-pass"]}`);
  process.exit(1);
}
