/**
 * The shared AI tool-calling loop (used by Chat and the dashboard Ask box).
 *
 * General questions must work through tools, not canned templates:
 *   "When did we stay at Ritz?"                  -> search_transactions { merchant: "Ritz" }
 *   "How much did we spend in August this year?" -> search_transactions { from_date, to_date }
 * The fake Gemini API rejects the `function` role like the real API does.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFakeGemini, lastFunctionResults, FakeApiError } from "./fakeGemini";
import type { FakeScript } from "./fakeGemini";
import { merchantRenameContextFromRecords } from "@/lib/merchantAliases";
import { merchantSlug } from "@/lib/applyRules";
import { AI_EXPENSES, makeAiProfile, NO_REVIEWS } from "./aiFixtures";

let fake = makeFakeGemini(() => ({ text: "" }));

vi.mock("@google/generative-ai", async () => {
  const actual = await vi.importActual<typeof import("@google/generative-ai")>("@google/generative-ai");
  return {
    ...actual,
    GoogleGenerativeAI: class {
      getGenerativeModel() {
        return { generateContent: (req: { contents: unknown[] }) => fake.generateContent(req as never) };
      }
    },
  };
});

import { queryLLMWithTools, describeLLMError, MAX_TOOL_ROUNDS, historyToContents } from "@/lib/chat/llmQuery";

function useScript(script: FakeScript) {
  fake = makeFakeGemini(script);
}

/** Round 0: ask for one tool call. Round 1: answer from what the tool returned. */
function oneToolThenAnswer(call: { name: string; args: Record<string, unknown> }): FakeScript {
  return (contents, round) => {
    if (round === 0) return { call: [call] };
    const results = lastFunctionResults(contents);
    return { text: JSON.stringify(results[0]?.response ?? null) };
  };
}

describe("queryLLMWithTools: general questions use tools", () => {
  beforeEach(() => {
    useScript(() => ({ text: "" }));
  });

  it("'When did we stay at Ritz?' -> merchant search finds the Ritz stay with its date", async () => {
    useScript(oneToolThenAnswer({ name: "search_transactions", args: { merchant: "Ritz" } }));
    const answer = await queryLLMWithTools("test-key", "When did we stay at Ritz?", makeAiProfile(), NO_REVIEWS);
    const result = JSON.parse(answer);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].date).toBe("2026-08-12");
    expect(result.rows[0].merchant).toBe("THE RITZ-CARLTON TORONTO");
    expect(result.rows[0].amount).toContain("1,200");
  });

  it("'How much did we spend in August this year?' -> date-range search totals August", async () => {
    useScript(
      oneToolThenAnswer({
        name: "search_transactions",
        args: { from_date: "2026-08", to_date: "2026-08" },
      }),
    );
    const answer = await queryLLMWithTools(
      "test-key",
      "How much did we spend in August this year?",
      makeAiProfile(),
      NO_REVIEWS,
    );
    const result = JSON.parse(answer);
    // 60 + 140 + 1,200 + 80, computed by hand from the fixture.
    expect(result.total_amount).toContain("1,480");
    expect(result.rows.map((r: { date: string }) => r.date)).toEqual([
      "2026-08-29",
      "2026-08-21",
      "2026-08-12",
      "2026-08-03",
    ]);
  });

  it("sends tool results back as a `user` turn and never uses the `function` role", async () => {
    useScript(oneToolThenAnswer({ name: "search_transactions", args: { merchant: "Ritz" } }));
    await queryLLMWithTools("test-key", "When did we stay at Ritz?", makeAiProfile(), NO_REVIEWS);

    expect(fake.requests).toHaveLength(2);
    const second = fake.requests[1];
    expect(second.map((c) => c.role)).toEqual(["user", "model", "user"]);
    expect(second[1].parts.some((p) => "functionCall" in p)).toBe(true);
    expect(second[2].parts.every((p) => "functionResponse" in p)).toBe(true);
    for (const req of fake.requests) {
      expect(req.every((c) => c.role === "user" || c.role === "model")).toBe(true);
    }
  });

  it("answers several tool calls in one turn", async () => {
    useScript((contents, round) =>
      round === 0
        ? {
            call: [
              { name: "search_transactions", args: { merchant: "Ritz" } },
              { name: "search_transactions", args: { merchant: "Metro" } },
            ],
          }
        : { text: String(lastFunctionResults(contents).length) },
    );
    const answer = await queryLLMWithTools("k", "q", makeAiProfile(), NO_REVIEWS);
    expect(answer).toBe("2");
  });

  it("passes the merchant rename context to the tools (same names as the app)", async () => {
    useScript(oneToolThenAnswer({ name: "search_transactions", args: { merchant: "Ritz Hotel" } }));
    const renameCtx = merchantRenameContextFromRecords(
      [],
      [{ id: merchantSlug("THE RITZ-CARLTON TORONTO"), displayName: "Ritz Hotel" }],
    );
    const answer = await queryLLMWithTools("k", "q", makeAiProfile(), NO_REVIEWS, [], { renameCtx });
    const result = JSON.parse(answer);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].merchant).toBe("Ritz Hotel");

    // Without the rename context the same search finds nothing.
    useScript(oneToolThenAnswer({ name: "search_transactions", args: { merchant: "Ritz Hotel" } }));
    const plain = JSON.parse(await queryLLMWithTools("k", "q", makeAiProfile(), NO_REVIEWS));
    expect(plain.rows).toEqual([]);
  });

  it("keeps prior chat turns, starting with a user turn", async () => {
    useScript(() => ({ text: "ok" }));
    await queryLLMWithTools("k", "and last month?", makeAiProfile(), NO_REVIEWS, [
      { role: "assistant", content: "Hi, ask me anything." },
      { role: "user", content: "How much at Metro?" },
      { role: "assistant", content: "$330" },
    ]);
    expect(fake.requests[0].map((c) => c.role)).toEqual(["user", "model", "user"]);
    expect(historyToContents([{ role: "assistant", content: "x" }])).toEqual([
      { role: "model", parts: [{ text: "x" }] },
    ]);
  });

  it("an unknown tool is reported to the model, not thrown", async () => {
    useScript((contents, round) =>
      round === 0
        ? { call: [{ name: "does_not_exist", args: {} }] }
        : { text: JSON.stringify(lastFunctionResults(contents)[0].response) },
    );
    const answer = await queryLLMWithTools("k", "q", makeAiProfile(), NO_REVIEWS);
    expect(JSON.parse(answer).error).toMatch(/Unknown tool/);
  });

  it("after the maximum tool rounds it forces a text answer", async () => {
    useScript(() => ({ call: [{ name: "search_transactions", args: { merchant: "Ritz" } }] }));
    // The fake keeps asking for tools, so the final forced call also returns calls: text() is "".
    const answer = await queryLLMWithTools("k", "q", makeAiProfile(), NO_REVIEWS);
    expect(answer).toBe("");
    expect(fake.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
  });
});

describe("queryLLMWithTools: API failures are thrown, not hidden", () => {
  it("rethrows the API error so the route can report it", async () => {
    fake = {
      requests: [],
      generateContent: async () => {
        throw new FakeApiError(503, "model overloaded");
      },
    };
    await expect(queryLLMWithTools("k", "q", makeAiProfile(), NO_REVIEWS)).rejects.toMatchObject({ status: 503 });
  });

  it("fixtures sanity: Ritz is in the data once", () => {
    expect(AI_EXPENSES.filter((t) => /ritz/i.test(t.merchant))).toHaveLength(1);
  });
});

describe("describeLLMError", () => {
  it("reports status and message without the API key", () => {
    const err = Object.assign(new Error("failed https://x/y?key=AIzaSyA1234567890123456789012345 [400]"), { status: 400 });
    const line = describeLLMError(err);
    expect(line).toContain("status=400");
    expect(line).not.toContain("AIzaSy");
    expect(line).toContain("[redacted]");
  });
});
