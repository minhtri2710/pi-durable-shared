import assert from "node:assert/strict";
import test from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { bridgeRuntime } from "./isolated-session.ts";

test("bridgeRuntime checks all provider models via hasConfiguredAuth and falls back to getApiKeyAndHeaders when auth cache lags", async () => {
  const faux = fauxProvider({ provider: "p", models: [{ id: "m1" }, { id: "m2" }] });
  const seenResolve: string[] = [];
  const source = {
    getAll: () => faux.models,
    getProvider: () => undefined,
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
