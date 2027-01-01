/** The provider ids accounts are registered under, apart from the engine so that a bundle can use them alone. */

/** Provider id of the active slot: `codex` for `openai-codex`, `anthropic` for `anthropic`. */
const ACTIVE: Record<string, string> = { anthropic: "anthropic", "openai-codex": "codex", xai: "xai", "github-copilot": "copilot" };
/** The id that follows a provider's active account. */
export const activeProviderId = (provider: string): string => ACTIVE[provider] ?? provider;
export const accountProviderId = (provider: string, account: string): string => `${activeProviderId(provider)}-${account}`;
