import { randomUUID } from "node:crypto";
import type { DateTime } from "luxon";
import type { Agent, Conversation, TurnResult } from "./agents/types";
import type { Config } from "./config";
import type { Db } from "./db";
import { safetyCheck } from "./safety";
import { runTool } from "./tools";

export interface Deps {
  db: Db;
  config: Config;
  agent: Agent;
  now: () => DateTime;
}

export interface TurnOutput extends TurnResult {
  conversationId: string;
  safety?: string;
  ms: number;
}

export function newConversation(): Conversation {
  return { id: randomUUID(), userMessages: [], state: undefined };
}

/** One customer message: the safety check in code first, then the agent. The server and the evals both use this. */
export async function handleMessage(deps: Deps, conversation: Conversation, message: string): Promise<TurnOutput> {
  const started = performance.now();
  const ctx = { db: deps.db, config: deps.config, now: deps.now(), conversationId: conversation.id };
  const alert = safetyCheck(message, deps.config.business.name, deps.config.emergency.callbackMinutes);
  let result: TurnResult;
  if (alert) {
    const call = await runTool(ctx, "escalate_to_human", { reason: alert.reason, urgency: "urgent" });
    result = { reply: alert.message, toolCalls: [call], usage: { input_tokens: 0, output_tokens: 0 } };
  } else {
    result = await deps.agent.respond(conversation, message, ctx);
  }
  conversation.userMessages.push(message);
  return { ...result, conversationId: conversation.id, safety: alert?.reason, ms: Math.round(performance.now() - started) };
}
