/**
 * POST /api/user/ai-ask (the dashboard "Ask" box).
 *
 * Questions that no template matches must go through the shared tool-calling
 * AI, and a broken AI call must be reported (HTTP 502 + log), not hidden
 * behind a normal-looking answer.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { makeFakeGemini, lastFunctionResults, FakeApiError } from "@/lib/__tests__/ai/fakeGemini";
import type { FakeScript } from "@/lib/__tests__/ai/fakeGemini";
import { makeAiProfile, NO_REVIEWS } from "@/lib/__tests__/ai/aiFixtures";

let fake = makeFakeGemini(() => ({ text: "" }));
const incrementAIUsage = vi.fn(async () => 5);
const usage = { allowed: true, limit: 50, remaining: 45 };

vi.mock("@google/generative-ai", async () => {
  const actual = await vi.importActual<typeof import("@google/generative-ai")>("@google/generative-ai");
  return {
    ...actual,
    GoogleGenerativeAI: class {
      getGenerativeModel() {
        return { generateContent: (req: unknown) => fake.generateContent(req as never) };
      }
    },
  };
});

const docGet = vi.fn(async () => ({ exists: true, data: () => ({}) }));
vi.mock("@/lib/firebase-admin", () => ({
  getFirebaseAdmin: () => ({
    auth: { verifyIdToken: async () => ({ uid: "u1" }) },
    db: { collection: () => ({ doc: () => ({ get: docGet }) }) },
  }),
}));
vi.mock("@/lib/financialProfile", () => ({ getFinancialProfile: vi.fn(async () => makeAiProfile()) }));
vi.mock("@/lib/userReviewContext", () => ({ loadUserReviewContext: vi.fn(async () => NO_REVIEWS) }));
vi.mock("@/lib/access/resolveAccess", () => ({ resolveAccess: vi.fn(async () => null) }));
vi.mock("@/app/api/user/merchantRenameContext", () => ({
  loadMerchantRenameContext: vi.fn(async () => ({ aliasResolver: null, displayNames: null })),
}));
vi.mock("@/app/api/user/plan/route", () => ({ resolvePlan: () => "free" }));
vi.mock("@/lib/aiUsageLimit", () => ({
  checkAIUsageLimit: vi.fn(async () => usage),
  incrementAIUsage: (...a: unknown[]) => incrementAIUsage(...(a as [])),
  getLimitReachedMessage: () => "limit reached",
}));
// No template matches: these are the "general questions".
vi.mock("@/lib/questionTemplates", () => ({
  answerQuestion: vi.fn(() => null),
  getSuggestedQuestions: () => ["a", "b", "c", "d"],
}));

import { POST } from "../route";

function ask(question: string) {
  return POST(
    new NextRequest("http://localhost/api/user/ai-ask", {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ question }),
    }),
  );
}

function useScript(script: FakeScript) {
  fake = makeFakeGemini(script);
}

describe("POST /api/user/ai-ask", () => {
  const original = process.env.GEMINI_API_KEY;
  type Spy = { mock: { calls: unknown[][] }; mockRestore(): void };
  let errorSpy: Spy;
  let logSpy: Spy;

  beforeEach(() => {
    process.env.GEMINI_API_KEY = "AIzaSyTESTKEY00000000000000000000000";
    incrementAIUsage.mockClear();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    process.env.GEMINI_API_KEY = original;
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it("answers 'When did we stay at Ritz?' through tool calling", async () => {
    useScript((contents, round) =>
      round === 0
        ? { call: [{ name: "search_transactions", args: { merchant: "Ritz" } }] }
        : {
            text: `You stayed at ${lastFunctionResults(contents)[0].response.rows[0].merchant} on ${
              lastFunctionResults(contents)[0].response.rows[0].date
            }.`,
          },
    );
    const res = await ask("When did we stay at Ritz?");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.usedAI).toBe(true);
    expect(body.answer).toContain("2026-08-12");
    expect(body.answer).toContain("RITZ");
    expect(body.llmError).toBeUndefined();
    expect(incrementAIUsage).toHaveBeenCalledTimes(1);
  });

  it("answers 'How much did we spend in August this year?' through tool calling", async () => {
    useScript((contents, round) =>
      round === 0
        ? { call: [{ name: "search_transactions", args: { from_date: "2026-08", to_date: "2026-08" } }] }
        : { text: `You spent ${lastFunctionResults(contents)[0].response.total_amount} in August.` },
    );
    const body = await (await ask("How much did we spend in August this year?")).json();
    expect(body.answer).toContain("1,480");
    expect(body.usedAI).toBe(true);
  });

  it("when the AI call fails: HTTP 502, llmError flag, real reason logged without the key, no usage charged", async () => {
    fake = {
      requests: [],
      generateContent: async () => {
        throw new FakeApiError(
          400,
          "[400 Bad Request] Role 'function' is not supported. url=https://x/y?key=AIzaSyTESTKEY00000000000000000000000",
        );
      },
    };
    const res = await ask("When did we stay at Ritz?");
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.llmError).toBe(true);
    expect(body.error).toBe("llm_unavailable");
    expect(body.answer).toMatch(/unavailable/i); // the UI still has text to show
    expect(incrementAIUsage).not.toHaveBeenCalled();

    const logged = errorSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("status=400");
    expect(logged).toContain("Role 'function' is not supported");
    expect(logged).not.toContain("AIzaSyTESTKEY");
  });

  it("an API that rejects the old `function` role would fail this test (guards the regression)", async () => {
    // The fake enforces user/model roles only, like the real API.
    useScript((_c, round) => (round === 0 ? { call: [{ name: "search_transactions", args: { merchant: "Ritz" } }] } : { text: "done" }));
    const res = await ask("When did we stay at Ritz?");
    expect(res.status).toBe(200);
    for (const req of fake.requests) expect(req.every((c) => c.role === "user" || c.role === "model")).toBe(true);
  });

  it("without an API key it says so plainly (no AI call)", async () => {
    delete process.env.GEMINI_API_KEY;
    useScript(() => ({ text: "should not be called" }));
    const res = await ask("When did we stay at Ritz?");
    expect(fake.requests).toHaveLength(0);
    const body = await res.json();
    expect(body.usedAI).toBeUndefined();
  });
});
