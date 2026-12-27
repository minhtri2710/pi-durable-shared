import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { capRequest, outputCapProblem } from "./budget.ts";

const [model] = fauxProvider({ provider: "faux", models: [{ id: "m", cost: { input: 100, output: 100, cacheRead: 10, cacheWrite: 125 } }] }).models;
const context = (chars: number) => ({ messages: [{ role: "user" as const, content: "x".repeat(chars), timestamp: 0 }] });

test("a request's output is capped so its worst-case cost fits the remaining budget; one whose input alone does not fit is refused", () => {
  const capped = capRequest(model!, context(3500), { reasoning: "high" }, 0.5);
  assert.ok("options" in capped);
  assert.ok(capped.maxCostUsd <= 0.5, `${capped.maxCostUsd}`);
  const budget = capped.options.thinkingBudgets?.high ?? 0;
  assert.ok(capped.options.maxTokens! + budget <= 0.5 / 100e-6, "output plus thinking fit the budget at the output price");
  const roomy = capRequest(model!, context(3500), undefined, 100);
  assert.equal("options" in roomy && roomy.options.maxTokens, model!.maxTokens, "a large budget leaves the model's cap");
  assert.match((capRequest(model!, context(14_000), undefined, 0.5) as any).refused, /leaves no room/);
});

test("xhigh and max reasoning levels are capped cleanly through thinkingBudgets.high (pi-ai clamps both to high)", () => {
  for (const reasoning of ["xhigh", "max"] as const) {
    const capped = capRequest(model!, context(3500), { reasoning }, 0.5);
    assert.ok("options" in capped);
    assert.ok(capped.maxCostUsd <= 0.5, `${reasoning}: ${capped.maxCostUsd}`);
    const budget = capped.options.thinkingBudgets?.high ?? 0;
    assert.ok(budget > 0, `${reasoning} sets a positive high budget`);
    assert.ok(capped.options.maxTokens! + budget <= 0.5 / 100e-6, `${reasoning}: output plus thinking fit the budget`);
  }
});

test("1h cache write pricing (2x input) applies when cacheWrite > 0 or api is anthropic-messages, and not when cacheWrite is 0 on other APIs", () => {
  // context(3500) -> 1000 estimated tokens * 1.25 margin = 1250 input tokens.
  // With cacheWrite: 125, 1h cache write is 2 * 100 = 200 per 1M -> 1250 * 200e-6 = $0.25 input worst-case.
  const withCacheWrite = capRequest(model!, context(3500), undefined, 0.27);
  assert.match((withCacheWrite as any).refused, /\$0\.2500/, "1h write rate (2x input) prices 1250 tokens at $0.25, leaving < 256 output tokens in $0.27");

  const [noCacheModel] = fauxProvider({ provider: "faux", models: [{ id: "no-cw", cost: { input: 100, output: 100, cacheRead: 10, cacheWrite: 0 } }] }).models;
  const withoutCacheWrite = capRequest(noCacheModel!, context(3500), undefined, 0.27);
  assert.ok("options" in withoutCacheWrite, "cacheWrite: 0 on non-Anthropic model uses base input rate ($0.125), fitting 1450 output tokens in $0.27");
  assert.equal(withoutCacheWrite.maxCostUsd, 0.27);

  const anthropicNoCw = { ...noCacheModel!, api: "anthropic-messages" as const };
  const anthropicCapped = capRequest(anthropicNoCw, context(3500), undefined, 0.27);
  assert.match((anthropicCapped as any).refused, /\$0\.2500/, "anthropic-messages applies 2x input 1h write pricing even if cacheWrite is 0");
});

test("systemPrompt is counted on turn 1 (no assistant usage yet) and not double-counted after turn 1", () => {
  const [noCacheModel] = fauxProvider({ provider: "faux", models: [{ id: "m", cost: { input: 100, output: 100, cacheRead: 10, cacheWrite: 0 } }] }).models;
  const systemPrompt = "s".repeat(7000); // 2000 estimated tokens
  // Turn 1: lastUsageIndex === null -> 1000 user + 2000 system = 3000 * 1.25 = 3750 input tokens ($0.375)
  const turn1 = capRequest(noCacheModel!, { ...context(3500), systemPrompt }, undefined, 0.39);
  assert.match((turn1 as any).refused, /3750 input tokens/);

  // Turn 2: last assistant message reports 3000 totalTokens (already includes system prompt) + 0 trailing.
  // Should NOT add systemPrompt again: 3000 * 1.25 = 3750 tokens ($0.375), NOT (3000 + 2000) * 1.25 = 6250 ($0.625).
  const turn2Messages = [
    { role: "user" as const, content: "x".repeat(3500), timestamp: 1 },
    {
      role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }],
      api: noCacheModel!.api, provider: noCacheModel!.provider, model: noCacheModel!.id,
      usage: { input: 2900, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 3000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop" as const, timestamp: 2,
    },
  ];
  const turn2 = capRequest(noCacheModel!, { messages: turn2Messages, systemPrompt }, undefined, 0.5);
  assert.ok("options" in turn2, "turn 2 fits in $0.50 because systemPrompt is not double-counted");
  assert.equal(turn2.options.maxTokens, 1250);
});

test("a model whose response would not keep to the output cap is named, by its adapter or its sign-in", async () => {
  const openai = { api: "openai-responses", provider: "openai", baseUrl: "https://api.openai.com/v1" } as never as typeof model & object;
  const signedIn = (apiKey: string, baseUrl?: string) => ({ getAuth: async () => ({ auth: { apiKey, baseUrl } }) }) as never;
  assert.match((await outputCapProblem(signedIn("token"), openai))!, /ChatGPT sign-in/);
  assert.equal(await outputCapProblem(signedIn("sk-key"), openai), undefined);
  assert.equal(await outputCapProblem(signedIn("token"), openai, { apiKey: "sk-own" }), undefined);
  assert.equal(await outputCapProblem(signedIn("token", "https://proxy.example/v1"), openai), undefined);
  const uncapped = { api: "openai-codex-responses", provider: "openai-codex", compat: { supportsMaxOutputTokens: false } } as never;
  assert.match((await outputCapProblem(signedIn("sk-key"), uncapped))!, /disables the output cap/);
  assert.equal(await outputCapProblem(signedIn("token"), model!), undefined);
});
