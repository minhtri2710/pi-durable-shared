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
