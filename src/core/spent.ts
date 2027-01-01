/**
 * Answers that are about the account, not the request: another account can still serve it.
 *
 * Vendors send these under whatever status they like - Anthropic's "You're out of extra usage" and an
 * empty API-key balance are both 400, a weekly cap is 429, OpenAI's `insufficient_quota` 402 or 429 -
 * so the words decide, and a 400 without them stays a request error (#16).
 */
const OUT_OF_CREDIT = /credit balance is too low|insufficient[_ ]quota|exceeded your current quota|quota exceeded/iu;
/**
 * A plan window that is spent, as opposed to a key that cannot pay.
 *
 * Both stop the account and both fail over, but they are fixed differently: a balance is topped up,
 * a limit waits for its reset or an upgrade. Saying "out of credit" about a weekly cap sent people
 * to the billing page for something they had already paid for (issue #16).
 */
const OUT_OF_QUOTA = /usage limit|(?<!rate )limit reached|out of quota|extra usage|weekly limit|\bresets? (?:in|at)/iu;

export type Spent = "out-of-credit" | "out-of-quota";
export const SPENT_WORDS: Readonly<Record<Spent, string>> = { "out-of-credit": "is out of credit", "out-of-quota": "hit its account limit" };

export function spentAccount(message: string): Spent | undefined {
	if (OUT_OF_CREDIT.test(message)) return "out-of-credit";
	return OUT_OF_QUOTA.test(message) ? "out-of-quota" : undefined;
}
