import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

export type ModelSpec = { provider: string; modelId: string };

/** `provider/id` split at the first slash, or undefined when it names no provider or no id (`provider/` is refused). */
export function parseModel(spec: string): ModelSpec | undefined {
  const slash = spec.indexOf("/");
  return slash > 0 && slash < spec.length - 1 ? { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) } : undefined;
}

/** The authenticated model `spec` (provider/id) names, or an error naming it: checked before anything is stored, so a typo starts nothing. */
export function resolveModel(registry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">, spec: string): ModelSpec {
  const parsed = parseModel(spec), model = parsed && registry.find(parsed.provider, parsed.modelId);
  if (!parsed || !model || !registry.hasConfiguredAuth(model)) throw new Error(`Model is unknown or unauthenticated: ${spec}`);
  return parsed;
}
