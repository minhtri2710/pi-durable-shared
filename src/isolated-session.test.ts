import assert from "node:assert/strict";
import test from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { addUsage, bridgeRuntime, runtimeModel, zeroUsage } from "./isolated-session.ts";

test("bridgeRuntime checks all provider models via hasConfiguredAuth and falls back to getApiKeyAndHeaders when auth cache lags", async () => {
  const faux = fauxProvider({ provider: "p", models: [{ id: "m1" }, { id: "m2" }] });
  const seenResolve: string[] = [];
  const source = {
    getAll: () => faux.models,
    getProvider: () => ({ name: "Provider P", baseUrl: "https://api.example/v1", headers: { "x-custom": "1" } }),
    hasConfiguredAuth: (model: { id: string }) => model.id === "m2",
    getApiKeyAndHeaders: async (model: { id: string }) => {
      seenResolve.push(model.id);
      return model.id === "m2" ? { ok: true, apiKey: "k-m2" } : { ok: false };
    },
    stream: faux.provider.stream,
    streamSimple: faux.provider.streamSimple,
  } as any;
  const runtime = await bridgeRuntime(ModelRuntime, source);
  const provider = runtime.getProvider("p")!;
  assert.ok(provider);
  assert.equal(provider.baseUrl, "https://api.example/v1");
  assert.deepEqual(provider.headers, { "x-custom": "1" });
  assert.deepEqual(await provider.auth.apiKey!.check!({} as any), { type: "api_key", source: "Pi session" });
  assert.deepEqual(seenResolve, [], "check used hasConfiguredAuth without probing m1");
  const resolved = await provider.auth.apiKey!.resolve!({} as any);
  assert.equal(resolved?.auth.apiKey, "k-m2");
  assert.deepEqual(seenResolve, ["m2"], "resolve tried the model with configured auth first");

  // Cached hasConfiguredAuth lags behind a just-registered provider: fall back to direct resolution across models.
  seenResolve.length = 0;
  source.hasConfiguredAuth = () => false;
  assert.deepEqual(await provider.auth.apiKey!.check!({} as any), { type: "api_key", source: "Pi session" });
  assert.deepEqual(seenResolve, ["m1", "m2"]);

  // No model has auth anywhere.
  source.getApiKeyAndHeaders = async () => ({ ok: false });
  assert.equal(await provider.auth.apiKey!.check!({} as any), undefined);
  assert.equal(await provider.auth.apiKey!.resolve!({} as any), undefined);
});

test("runtimeModel parses provider/id with parseModel and returns undefined for malformed specs", () => {
  const seen: [string, string][] = [];
  const runtime = { getModel: (p: string, id: string) => { seen.push([p, id]); return { provider: p, id }; } } as any;
  assert.deepEqual(runtimeModel(runtime, "p/m/v2"), { provider: "p", id: "m/v2" });
  for (const bad of ["", "noslash", "/id", "provider/"]) assert.equal(runtimeModel(runtime, bad), undefined, bad);
  assert.deepEqual(seen, [["p", "m/v2"]]);
});

test("addUsage sums token counts, optional breakdowns, and totalFromProvider only when both parts carry it", () => {
  const a = { ...zeroUsage(), input: 10, reasoning: 3, cost: { ...zeroUsage().cost, input: 0.1, total: 0.1, totalFromProvider: true } };
  const b = { ...zeroUsage(), input: 5, cacheWrite1h: 2, cost: { ...zeroUsage().cost, input: 0.2, total: 0.2, totalFromProvider: true } };
  const c = { ...zeroUsage(), input: 1, cost: { ...zeroUsage().cost, input: 0.05, total: 0.05 } };
  const ab = addUsage(a, b);
  assert.equal(ab.input, 15);
  assert.equal(ab.reasoning, 3);
  assert.equal(ab.cacheWrite1h, 2);
  assert.equal("imageOutput" in ab, false);
  assert.equal(ab.cost.totalFromProvider, true);
  const abc = addUsage(ab, c);
  assert.equal(abc.cost.totalFromProvider, undefined);
});
