/**
 * Key of the output cap a model instance sends when a request sets none.
 *
 * @remarks
 * A registered symbol, so the runtime can read the cap without importing a
 * provider (and its SDK). Only providers that always send a cap define it:
 * Anthropic requires `max_tokens`, so it sends its instance `maxTokens`.
 *
 * @internal
 */
export const DEFAULT_MAX_OUTPUT_TOKENS: unique symbol = Symbol.for(
  "adk-llm-bridge.defaultMaxOutputTokens",
);

/**
 * The cap `model` sends when the request sets no `maxOutputTokens`, or
 * `undefined` when it is not a bridge model that always sends one (a model
 * name string, another provider, or a provider that leaves the cap unset).
 *
 * @internal
 */
export function defaultMaxOutputTokens(model: unknown): number | undefined {
  if (typeof model !== "object" || model === null) return undefined;
  const cap = (model as { [DEFAULT_MAX_OUTPUT_TOKENS]?: unknown })[
    DEFAULT_MAX_OUTPUT_TOKENS
  ];
  return typeof cap === "number" && Number.isInteger(cap) && cap > 0
    ? cap
    : undefined;
}
