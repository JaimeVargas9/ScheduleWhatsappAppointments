import type { ChatMessage, ToolDefinition } from './llm.js';

// COM-01: Ollama silently drops the start of the prompt when it exceeds num_ctx, which would cut
// the system prompt (rules, schedule, services). We estimate tokens and trim the oldest history instead.

// ponytail: ~3.5 characters per token for Spanish with this kind of tokenizer; use the model's
// tokenizer (Ollama /api/tokenize) if the estimate ever proves too loose.
export const estimateTokens = (text: string) => Math.ceil(text.length / 3.5);

const messageTokens = (m: ChatMessage) =>
  estimateTokens(m.content) +
  ('tool_calls' in m && m.tool_calls ? estimateTokens(JSON.stringify(m.tool_calls)) : 0) +
  4;

// Room left for the model's answer and the tool results of this turn.
export const RESPONSE_RESERVE = 1536;

export function promptBudget(system: string, tools: ToolDefinition[] | undefined, numCtx: number) {
  const fixed = estimateTokens(system) + (tools ? estimateTokens(JSON.stringify(tools)) : 0);
  return { fixed, available: numCtx - RESPONSE_RESERVE - fixed };
}

// Keeps the most recent messages that fit, always starting the history at a client message.
export function fitHistory<T extends ChatMessage>(
  history: T[],
  available: number,
): { kept: T[]; dropped: number } {
  let used = 0;
  let start = history.length;
  while (start > 0 && used + messageTokens(history[start - 1]!) <= available)
    used += messageTokens(history[--start]!);
  while (start < history.length && history[start]!.role !== 'user') start++;
  return { kept: history.slice(start), dropped: start };
}
