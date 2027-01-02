/** The provider ids accounts are registered under, apart from the engine so that a bundle can use them alone. */

/** Provider id of the active slot: `codex` for `openai-codex`, `anthropic` for `anthropic`. */
const ACTIVE: Record<string, string> = { anthropic: "anthropic", "openai-codex": "codex", xai: "xai", "github-copilot": "copilot" };
/** The id that follows a provider's active account. */
export const activeProviderId = (provider: string): string => ACTIVE[provider] ?? provider;
export const accountProviderId = (provider: string, account: string): string => {
	const id = `${activeProviderId(provider)}-${account}`;
	// An OpenAI account may be called `codex`, and that id is Codex's own.
	return id === "openai-codex" ? "openai-codex-account" : id;
};

/** What the store holds, as far as the ids go. */
export type StoredProviders = Readonly<Record<string, { readonly active?: string; readonly accounts?: Readonly<Record<string, unknown>> } | undefined>>;

/** The account a provider id stands for: the one it names, or its provider's active one. */
export function accountOf(id: string, stored: StoredProviders): { provider: string; account?: string } | undefined {
	const providers = Object.entries(stored);
	for (const [provider, state] of providers) if (id === provider || id === activeProviderId(provider)) return { provider, account: state?.active };
	for (const [provider, state] of providers)
		for (const account of Object.keys(state?.accounts ?? {})) if (id === accountProviderId(provider, account)) return { provider, account };
	return undefined;
}
