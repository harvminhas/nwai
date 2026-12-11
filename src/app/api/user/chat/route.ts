/**
 * POST /api/user/chat
 *
 * AI chat with Gemini function calling.
 *
 * Flow:
 *   1. Load financial profile from cache (single Firestore read).
 *   2. Build compact system context (balances, monthly totals — no transaction list).
 *   3. Non-streaming round: send message to Gemini with tool declarations.
 *   4. If model returns function call(s): execute them in-memory (no extra DB reads),
 *      send results back, repeat up to MAX_TOOL_ROUNDS.
 *   5. Stream the final text response back to the client.
 *
 * Adding a new tool: add its FunctionDeclaration in src/lib/chat/tools.ts
 * and its execute* function + executeTool switch in src/lib/chat/executor.ts.
 */

import { NextRequest, NextResponse } from "next/server";
import { getFirebaseAdmin } from "@/lib/firebase-admin";
import { getFinancialProfile } from "@/lib/financialProfile";
import { loadUserReviewContext } from "@/lib/userReviewContext";
import { resolvePlan } from "@/app/api/user/plan/route";
import { resolveAccess } from "@/lib/access/resolveAccess";
import { queryLLMWithTools, describeLLMError, LLM_UNAVAILABLE_MESSAGE } from "@/lib/chat/llmQuery";
import type { ChatMessage } from "@/lib/chat/llmQuery";
import { cleanAIAnswer } from "@/lib/chat/answerPostProcessor";
import { checkAIUsageLimit, incrementAIUsage, getLimitReachedMessage } from "@/lib/aiUsageLimit";
import { loadMerchantRenameContext } from "@/app/api/user/merchantRenameContext";

const STREAM_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-cache",
};

// ── route handler ──────────────────────────────────────────────────────────────

export async function POST(req: NextRequest) {
  // ── 1. Auth ────────────────────────────────────────────────────────────────
  const authHeader = req.headers.get("Authorization") ?? "";
  const idToken    = authHeader.replace("Bearer ", "").trim();
  if (!idToken) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { auth, db } = getFirebaseAdmin();
  let actorUid: string;
  try {
    const decoded = await auth.verifyIdToken(idToken);
    actorUid      = decoded.uid;
  } catch {
    return NextResponse.json({ error: "Invalid token" }, { status: 401 });
  }

  // ── 2. Resolve active profile (own vs. shared partner) ────────────────────
  const access    = await resolveAccess(req, db);
  const targetUid = access?.targetUid ?? actorUid;

  // ── 3. Check AI usage limit (Free users have 50/month) ────────────────────
  const actorDoc  = await db.collection("users").doc(actorUid).get();
  const actorPlan = resolvePlan(
    actorDoc.exists ? (actorDoc.data() as Record<string, unknown>) : undefined,
  ) ?? "free";
  
  const usageCheck = await checkAIUsageLimit(actorUid, db, actorPlan);
  if (!usageCheck.allowed) {
    return NextResponse.json(
      { error: getLimitReachedMessage() },
      { status: 429 },
    );
  }

  // ── 4. Parse body ─────────────────────────────────────────────────────────
  let message: string;
  let history: ChatMessage[];
  try {
    const body = await req.json();
    message    = (body.message ?? "").trim();
    history    = Array.isArray(body.history) ? body.history : [];
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  if (!message) {
    return NextResponse.json({ error: "Message is required" }, { status: 400 });
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return NextResponse.json({ error: "AI not configured" }, { status: 500 });

  // ── 5. Load financial profile (uses cache — no per-request rebuild) ────────
  console.log(`[chat] POST uid=${targetUid} message="${message.slice(0, 60)}"`);
  const [profile, renameCtx] = await Promise.all([
    getFinancialProfile(targetUid, db),
    loadMerchantRenameContext(targetUid, db),
  ]);
  console.log(`[chat] profile loaded — expTxns=${profile.expenseTxns.length} months=${profile.allTxMonths.length} stale=${profile.cacheStale ?? false}`);

  // ── 5b. Load user review context (classifications for income/spending/savings) ─
  const reviewContext = await loadUserReviewContext(targetUid, db);
  console.log(`[chat] reviews loaded — income=${reviewContext.incomeDepositReviews.size} debt=${reviewContext.debtPaymentReviews.length} savings=${reviewContext.savingsConfirmedItems.size}`);

  // ── 6-9. Ask Gemini with tool calling (shared with the dashboard Ask box) ──
  // One tool loop in queryLLMWithTools: the model picks tools, we run them
  // in memory (same rename context as the app), and it writes the answer.
  let finalText: string;
  try {
    finalText = await queryLLMWithTools(apiKey, message, profile, reviewContext, history, {
      renameCtx,
      onToolResult: (name, args, toolResult) => {
        const rows = toolResult.data?.rows;
        console.log(`[chat] tool=${name}(${JSON.stringify(args)}) ok=${toolResult.ok} rows=${Array.isArray(rows) ? rows.length : "n/a"}`);
      },
    });
  } catch (err) {
    console.error("[chat] LLM error:", describeLLMError(err));
    return NextResponse.json({ error: LLM_UNAVAILABLE_MESSAGE }, { status: 502 });
  }

  // ── 10. Stream the final answer back ──────────────────────────────────────
  // We have the full text from the non-streaming calls above.
  // Clean it (remove tool names/attribution) before streaming.
  // Write it to a ReadableStream so the client-side streaming reader works
  // identically to the previous implementation.
  
  // Increment usage counter after successful LLM response
  await incrementAIUsage(actorUid, db);
  
  const encoder    = new TextEncoder();
  const textToSend = cleanAIAnswer(finalText);

  const stream = new ReadableStream({
    start(controller) {
      // Emit in ~80-char chunks to give a streaming feel
      const CHUNK = 80;
      for (let i = 0; i < textToSend.length; i += CHUNK) {
        controller.enqueue(encoder.encode(textToSend.slice(i, i + CHUNK)));
      }
      controller.close();
    },
  });

  return new Response(stream, { headers: STREAM_HEADERS });
}
