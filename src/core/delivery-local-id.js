"use strict";

/**
 * What counts as a delivery "local id".
 *
 * Every outbound channel names the message it just sent, and the name is used to
 * correlate the send with what the reader later sees:
 *
 *   - the official iLink channel and the WeFlow UIA bridge return the client's own
 *     **numeric** message id (`localId: 42`);
 *   - the CUA channel has no server id at all, so `outbound.js` derives one from
 *     content (`sha256(talker\0text\0attempt)` truncated to 16 hex chars).
 *
 * Until 2026-10-09 every consumer normalized this field with a *digits-only* helper, so
 * a CUA send arrived with `localId: ""` and the reply obligation was stored without any
 * id to reconcile against - the operator's complaint ("the ledger says the bot did not
 * send, while the message is in the chat") had one more contributing layer besides the
 * `verified` verdict: even a fully verified desktop reply could not be tied back to a
 * concrete outbound record.
 *
 * This helper accepts both shapes and keeps the numeric behaviour byte-for-byte
 * identical (BigInt normalization, so `"0042"` and `42` both become `"42"`), because
 * numeric ids are compared for equality and stored in JSON by the ledger and the
 * obligation store.
 *
 * It deliberately does NOT accept arbitrary text: an id may end up in logs, in the
 * ledger and in `reply-obligations.json`, so the opaque form is restricted to a short
 * token of `[A-Za-z0-9_-]` (which is exactly what `cua.localIdFor` produces, and what a
 * future driver's hash-shaped id would look like).
 */

/** The opaque (non-numeric) shape: a short, log-safe token. */
const OPAQUE_LOCAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/u;

function normalizeDeliveryLocalId(value) {
  if (value === undefined || value === null) {
    return "";
  }
  const text = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  if (!text) {
    return "";
  }
  if (/^\d+$/u.test(text)) {
    try {
      const parsed = BigInt(text);
      return parsed > 0n ? parsed.toString() : "";
    } catch {
      return "";
    }
  }
  return OPAQUE_LOCAL_ID.test(text) ? text : "";
}

module.exports = { normalizeDeliveryLocalId, OPAQUE_LOCAL_ID };
