/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
// Shared API key / auth / quota error classifier for both client and Node tests.

const API_KEY_ERROR_RE =
  /API[_\s-]?KEY|api key|not valid|not allowed|allowlist|not configured|unauthenticated|unauthorized|permission[_\s-]?denied|permission|forbidden|quota|billing/i;

/**
 * Returns true when an error object, message, or HTTP/WS status indicates a
 * missing, invalid, unauthorized, un-allowlisted, or quota/billing-blocked Gemini API key.
 * @param {unknown} err
 * @param {number} [status]
 * @returns {boolean}
 */
export function isApiKeyError(err, status) {
  const errObj = err && typeof err === 'object' ? /** @type {Record<string, unknown>} */ (err) : null;
  const rawCode = status ?? errObj?.status ?? errObj?.statusCode ?? errObj?.code;
  const code = Number(rawCode);
  if (code === 401 || code === 403) {
    return true;
  }
  if (typeof rawCode === 'string' && /^(UNAUTHENTICATED|PERMISSION_DENIED)$/i.test(rawCode)) {
    return true;
  }
  const message =
    typeof err === 'string'
      ? err
      : String(
          errObj?.message ??
            errObj?.reason ??
            (errObj?.error && typeof errObj.error === 'object'
              ? /** @type {Record<string, unknown>} */ (errObj.error).message
              : '') ??
            '',
        );
  if (code === 1008 && (!message.trim() || API_KEY_ERROR_RE.test(message))) {
    return true;
  }
  return API_KEY_ERROR_RE.test(message);
}
