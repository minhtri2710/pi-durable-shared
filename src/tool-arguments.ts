import type { TSchema } from "typebox";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Models sometimes send nested array/object parameters as JSON strings; parse those so schema validation sees the real type.
export function parseJsonStringArguments(schema: TSchema): (args: unknown) => any {
  const properties = (schema as { properties?: Record<string, { type?: unknown }> }).properties ?? {};
  const structured = Object.entries(properties).flatMap(([key, property]) =>
    property.type === "array" || property.type === "object" ? [[key, property.type] as const] : [],
  );
  return (args) => {
    if (!isPlainObject(args)) return args;
    let result = args;
    for (const [key, type] of structured) {
      const value = args[key];
      if (typeof value !== "string") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        continue;
      }
      if (type === "array" ? Array.isArray(parsed) : isPlainObject(parsed)) {
        result = { ...result, [key]: parsed };
      }
    }
    return result;
  };
}
