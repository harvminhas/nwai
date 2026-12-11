/**
 * Shared LLM query logic for AI chat with tool calling.
 *
 * Used by:
 * - /api/user/chat (multi-turn conversation)
 * - /api/user/ai-ask (single-turn question answering on the dashboard)
 *
 * One tool-calling loop for both: the model picks tools from CHAT_TOOLS,
 * we run them with `executeTool`, and send the results back.
 *
 * Function results are sent back as a `user`-role turn. The Gemini API no
 * longer accepts the `function` role that `chat.sendMessage(parts)` produces
 * in @google/generative-ai (it answers 400 "Role 'function' is not
 * supported"), which broke every question that needed a tool. We therefore
 * build the `contents` ourselves instead of using `startChat`.
 */

import { FunctionCallingMode, GoogleGenerativeAI } from "@google/generative-ai";
import type { Content, Part } from "@google/generative-ai";
import type { FinancialProfileCache } from "@/lib/financialProfile";
import type { UserReviewContext } from "@/lib/userReviewContext";
import type { MerchantRenameContext } from "@/lib/merchantAliases";
import { CHAT_TOOLS } from "@/lib/chat/tools";
import { executeTool } from "@/lib/chat/executor";
import type { ToolParams, ToolResult } from "@/lib/chat/executor";
import { buildChatContext } from "@/lib/chat/context";

/** Max tool-call rounds per request (prevents runaway loops). */
export const MAX_TOOL_ROUNDS = 4;

export const LLM_MODEL = "gemini-2.5-flash";

/** Shown to the user when the model call fails (the real error goes to server logs). */
export const LLM_UNAVAILABLE_MESSAGE =
  "The AI assistant is unavailable right now. Please try again later, or ask in the Chat page for more detailed help.";

/**
 * One safe log line for a failed model call: HTTP status and the API's error
 * text. Never includes the API key.
 */
export function describeLLMError(err: unknown): string {
  const e = err as { status?: number; statusText?: string; message?: string } | null;
  const status = e?.status ?? "n/a";
  const raw = typeof e?.message === "string" ? e.message : String(err);
  const message = raw.replace(/([?&]key=)[^&\s]+/gi, "$1[redacted]").replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]");
  return `status=${status} ${message.slice(0, 600)}`;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface QueryLLMOptions {
  /** Merchant renames/aliases, so tools match what the user sees in the app. */
  renameCtx?: MerchantRenameContext | null;
  /** Called after each tool runs (used by the chat route for server logs). */
  onToolResult?: (name: string, args: unknown, result: ToolResult) => void;
}

/**
 * Convert chat history to Gemini contents. Gemini requires the conversation
 * to start with a `user` turn, so any leading model messages are dropped.
 */
export function historyToContents(history: ChatMessage[]): Content[] {
  const raw: Content[] = history.slice(-20).map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
  const firstUserIdx = raw.findIndex((m) => m.role === "user");
  return firstUserIdx > 0 ? raw.slice(firstUserIdx) : raw;
}

/**
 * Query the LLM with tool calling support.
 * Returns the final text response after executing any tool calls.
 *
 * Throws on API errors (the callers decide how to surface them).
 *
 * @param apiKey - Gemini API key
 * @param message - User's question
 * @param profile - Financial profile cache
 * @param reviewContext - User review context (income/debt/savings classifications)
 * @param history - Previous conversation history (optional)
 * @param options - Rename context and tool-call hook (optional)
 */
export async function queryLLMWithTools(
  apiKey: string,
  message: string,
  profile: FinancialProfileCache,
  reviewContext: UserReviewContext,
  history: ChatMessage[] = [],
  options: QueryLLMOptions = {},
): Promise<string> {
  const systemContext = buildChatContext(profile, reviewContext);

  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: LLM_MODEL,
    systemInstruction: systemContext,
    tools: CHAT_TOOLS,
  });

  const contents: Content[] = [
    ...historyToContents(history),
    { role: "user", parts: [{ text: message }] },
  ];

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const result = await model.generateContent({ contents });
    const response = result.response;
    const functionCalls = response.functionCalls();

    if (!functionCalls || functionCalls.length === 0) {
      return response.text() ?? "";
    }

    // Keep the model's own turn (with its function calls) in the conversation.
    const modelContent = response.candidates?.[0]?.content;
    contents.push({
      role: "model",
      parts: modelContent?.parts?.length
        ? modelContent.parts
        : functionCalls.map((fc) => ({ functionCall: fc }) as Part),
    });

    // Run every requested tool and answer them all in one `user` turn.
    const functionResponseParts: Part[] = functionCalls.map((fc) => {
      const toolResult = executeTool(
        fc.name,
        fc.args as ToolParams,
        profile,
        reviewContext,
        options.renameCtx,
      );
      options.onToolResult?.(fc.name, fc.args, toolResult);
      return {
        functionResponse: {
          name: fc.name,
          response: toolResult.ok
            ? (toolResult.data ?? {})
            : { error: toolResult.error ?? "Tool execution failed" },
        },
      } as Part;
    });
    contents.push({ role: "user", parts: functionResponseParts });
  }

  // Used every round on tools: force a text answer from what we have.
  const last = await model.generateContent({
    contents,
    toolConfig: { functionCallingConfig: { mode: FunctionCallingMode.NONE } },
  });
  return last.response.text() ?? "";
}
