// Shared by the server (validating model output) and the browser (validating API replies),
// so both sides agree on what a usable triage result is.

export const TOPICS = Object.freeze(["delivery", "pricing", "other"]);

export function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Returns a normalized `{ topic, draft }` when `value` matches the contract, otherwise `null`.
 * Unknown extra fields are dropped so they never reach the UI.
 *
 * @param {unknown} value
 * @returns {{ topic: string, draft: string } | null}
 */
export function toTriageResult(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { topic, draft } = /** @type {Record<string, unknown>} */ (value);
  if (typeof topic !== "string" || !TOPICS.includes(topic)) return null;
  if (!isNonEmptyString(draft)) return null;
  return { topic, draft: /** @type {string} */ (draft).trim() };
}
