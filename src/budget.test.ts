import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { capRequest } from "./budget.ts";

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
