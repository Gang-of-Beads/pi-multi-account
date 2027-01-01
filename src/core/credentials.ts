/**
 * Named API key profiles beside the OAuth accounts.
 *
 * pi-accounts lets a named account carry `{ type: "api_key", key }` instead of
 * a token pair, so one namespace, one alias rule and one pool cover both. A key
 * profile needs none of what makes an OAuth account awkward: no refresh, no
 * expiry, no rotation, no Claude Code billing identity. What it does need is a
 * single place that knows both shapes and keeps the rest of the runtime on the
 * one it already reads — `access`, the string that reaches the vendor.
 *
 * An OAuth account gets there through its provider's `toAuth`; a key profile is
 * already the wire credential.
 */
import type { OAuthCredential } from "@earendil-works/pi-ai";
import {
	defineOwnMap,
	normalizeApiKeyCredential,
	type ProviderAccountsData,
	type StoredApiKeyCredential,
	type StoredCredential,
} from "@narumitw/pi-accounts/src/account-store.ts";

export function isApiKeyCredential(credential: { type?: string } | undefined): credential is StoredApiKeyCredential {
	return credential?.type === "api_key";
}

/**
 * The credential in the shape the rest of the runtime reads. A key profile
 * never refreshes, so callers that rotate must test `type` first.
 */
export function wireCredential(credential: StoredCredential): OAuthCredential {
	if (!isApiKeyCredential(credential)) return credential;
	return { ...credential, access: credential.key } as unknown as OAuthCredential;
}

/**
 * What a paste leaves behind: a copied newline, or the quotes a shell added.
 * The rest of the rule — non-empty, no whitespace, no invisible control or
 * format character — is pi-accounts', which is what the store re-checks.
 */
export function normalizeApiKeyInput(input: string): StoredApiKeyCredential {
	return normalizeApiKeyCredential(input.trim().replace(/^["']|["']$/g, "").trim());
}

/**
 * A provider's accounts without this one. When it was the active one, Anthropic's first remaining
 * account takes its place, which every session start would do anyway: until then, each session that
 * follows the active account had none. For the other vendors the choice stays the user's.
 */
export function withoutAccount(provider: string, state: ProviderAccountsData, name: string): ProviderAccountsData {
	const accounts = defineOwnMap(state.accounts);
	delete accounts[name];
	return { accounts, active: state.active !== name ? state.active : provider === "anthropic" ? Object.keys(accounts)[0] : undefined };
}
