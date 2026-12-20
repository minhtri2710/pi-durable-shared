import { type Api, createProvider, InMemoryCredentialStore, type Model, type Usage } from "@earendil-works/pi-ai";
import type { createExtensionRuntime, ModelRegistry, ModelRuntime, ResourceLoader } from "@earendil-works/pi-coding-agent";

/**
 * A model runtime for isolated SDK sessions (factory runs, benchmark trials) whose providers are the session's own, so
 * extension providers and the session's credentials work there: every provider of `source` is registered as one that resolves auth and streams
 * through `source`. Nothing is read from or written to auth.json or models.json. `host` is Pi's `ModelRuntime`, passed by the
 * extension so this package never loads a copy of pi-coding-agent of its own.
 */
export async function bridgeRuntime(host: Pick<typeof ModelRuntime, "create">, source: ModelRegistry): Promise<ModelRuntime> {
  const runtime = await host.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const groups = new Map<string, Model<Api>[]>();
  for (const model of source.getAll()) groups.set(model.provider, [...groups.get(model.provider) ?? [], model]);
  for (const [id, models] of groups) {
    const original = source.getProvider(id);
    runtime.registerNativeProvider(createProvider<Api>({
      id,
      name: original?.name ?? id,
      auth: {
        apiKey: {
          name: `Pi session auth (${id})`,
          // Check all provider models via hasConfiguredAuth first (matching syncModels), then fall back to resolving directly when the cached configured-provider list lags a just-registered provider.
          async check() {
            if (models.some((model) => source.hasConfiguredAuth(model))) return { type: "api_key", source: "Pi session" };
            for (const model of models) if ((await source.getApiKeyAndHeaders(model)).ok) return { type: "api_key", source: "Pi session" };
            return undefined;
          },
          async resolve() {
            const preferred = models.find((model) => source.hasConfiguredAuth(model));
            const ordered = preferred ? [preferred, ...models.filter((model) => model !== preferred)] : models;
            for (const model of ordered) {
              const result = await source.getApiKeyAndHeaders(model);
              if (result.ok) return { auth: { apiKey: result.apiKey, headers: result.headers, baseUrl: result.baseUrl }, env: result.env, source: "Pi session" };
            }
            return undefined;
          },
        },
      },
      models,
      api: {
        stream: (model, context, options) => source.stream(model, context as any, options as any),
        streamSimple: (model, context, options) => source.streamSimple(model, context as any, options),
      },
    }));
  }
  return runtime;
}

/**
 * A loader with nothing in it: no extensions (so no MCP, codemode or subagents), skills, context files or prompts.
 * `createRuntime` is Pi's `createExtensionRuntime`.
 */
export const emptyLoader = (createRuntime: typeof createExtensionRuntime): ResourceLoader => ({
  getExtensions: () => ({ extensions: [], errors: [], runtime: createRuntime() }),
  getSkills: () => ({ skills: [], diagnostics: [] }),
  getPrompts: () => ({ prompts: [], diagnostics: [] }),
  getThemes: () => ({ themes: [], diagnostics: [] }),
  getAgentsFiles: () => ({ agentsFiles: [] }),
  getSystemPrompt: () => undefined,
  getSystemPromptSource: () => undefined,
  getAppendSystemPrompt: () => [],
  getAppendSystemPromptSources: () => [],
  extendResources: () => {},
  reload: async () => {},
});

/** The model `provider/id` of `runtime`, or undefined. */
export function runtimeModel(runtime: ModelRuntime, spec: string) {
  const slash = spec.indexOf("/");
  return runtime.getModel(spec.slice(0, slash), spec.slice(slash + 1)) as Model<Api> | undefined;
}

export const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
/** Every token field and cost category of `a` and `b` added. */
export const addUsage = (a: Usage, b: Usage): Usage => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, totalTokens: a.totalTokens + b.totalTokens, cost: { input: a.cost.input + b.cost.input, output: a.cost.output + b.cost.output, cacheRead: a.cost.cacheRead + b.cost.cacheRead, cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite, total: a.cost.total + b.cost.total } });
