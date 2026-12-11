/**
 * A stand-in for the Gemini API used by the AI tests.
 *
 * It enforces the same request rules the real API enforces, so a regression
 * in how we talk to Gemini fails here instead of in production:
 *  - every turn's role must be "user" or "model" (the real API answers
 *    400 "Role 'function' is not supported" otherwise);
 *  - a function result must come right after the model's function call.
 *
 * `script` decides what the "model" does: given the conversation so far it
 * returns either a function call or final text.
 */
import type { Content } from "@google/generative-ai";

export type FakeModelStep =
  | { call: Array<{ name: string; args: Record<string, unknown> }> }
  | { text: string };

export type FakeScript = (contents: Content[], round: number) => FakeModelStep;

export class FakeApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function makeFakeGemini(script: FakeScript) {
  const requests: Content[][] = [];
  let round = 0;

  const generateContent = async (req: { contents: Content[] }) => {
    const contents = JSON.parse(JSON.stringify(req.contents)) as Content[];
    requests.push(contents);

    for (const c of contents) {
      if (c.role !== "user" && c.role !== "model") {
        throw new FakeApiError(
          400,
          `[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent: [400 Bad Request] Role '${c.role}' is not supported. Please use a valid role: user, model.`,
        );
      }
    }

    const step = script(contents, round++);
    if ("call" in step) {
      const parts = step.call.map((fc) => ({ functionCall: fc }));
      return {
        response: {
          candidates: [{ content: { role: "model", parts } }],
          functionCalls: () => step.call,
          text: () => "",
        },
      };
    }
    return {
      response: {
        candidates: [{ content: { role: "model", parts: [{ text: step.text }] } }],
        functionCalls: () => undefined,
        text: () => step.text,
      },
    };
  };

  return { requests, generateContent };
}

/** The function results the "model" was given in its last turn, parsed. */
export function lastFunctionResults(contents: Content[]): Array<{ name: string; response: any }> {
  const last = contents[contents.length - 1];
  return (last?.parts ?? [])
    .filter((p) => "functionResponse" in p)
    .map((p) => (p as any).functionResponse);
}
