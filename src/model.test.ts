import assert from "node:assert/strict";
import test from "node:test";
import { parseModel, resolveModel } from "./model.ts";

const registry = (known: string[], authenticated: string[]) => ({
  find: (provider: string, id: string) => known.includes(`${provider}/${id}`) ? { provider, id } : undefined,
  hasConfiguredAuth: (model: { provider: string; id: string }) => authenticated.includes(`${model.provider}/${model.id}`),
}) as never;

test("parseModel splits at the first slash and refuses a spec with no provider or no id", () => {
  assert.deepEqual(parseModel("openai/gpt-5/mini"), { provider: "openai", modelId: "gpt-5/mini" });
  for (const spec of ["", "gpt", "/gpt", "provider/"]) assert.equal(parseModel(spec), undefined, spec);
});

test("resolveModel returns the spec of an authenticated model and names the spec otherwise, a trailing slash included", () => {
  const models = registry(["a/b", "a/locked"], ["a/b"]);
  assert.deepEqual(resolveModel(models, "a/b"), { provider: "a", modelId: "b" });
  for (const spec of ["a/locked", "a/missing", "provider/", "nothing"]) assert.throws(() => resolveModel(models, spec), new RegExp(`Model is unknown or unauthenticated: ${spec}`));
});
