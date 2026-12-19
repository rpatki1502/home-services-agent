import type { ToolCall, ToolContext } from "../tools";

export interface Usage {
  input_tokens: number;
  output_tokens: number;
}

export interface TurnResult {
  reply: string;
  toolCalls: ToolCall[];
  usage: Usage;
  refused?: boolean;
}

/** One conversation. Each agent keeps its own history format in `state`. */
export interface Conversation {
  id: string;
  userMessages: string[];
  state: unknown;
}

export interface Agent {
  readonly name: string;
  respond(conversation: Conversation, message: string, ctx: ToolContext): Promise<TurnResult>;
}
