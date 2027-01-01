// @ts-check
"use strict";
/*
 * roon-errors.js — what Roon's transport errors say on screen, and what a refused power or source command may try
 * next. Moved out of index.js in 2.1.1-t87, unchanged; lib/routes/output-standby.js is handed them.
 */

// Roon's transport errors arrive as bare names ("SourceControlNotFound"). Those
// are useful in a log and useless in a toast, so the ones a user can actually
// hit get a sentence that says what it means for them. Anything unmapped falls
// through unchanged rather than being hidden behind a generic apology.
// A function rather than a lookup table so the tests exercise THIS mapping
// instead of a copy injected beside it — the hole that let a v1.6.59 mutation
// reorder the year-source ranking without a single test noticing.
/** @param {any} name @returns {string | null} */
function roonErrorText(name) {
  switch (name) {
    case "SourceControlNotFound":
      return "This device didn't accept that from Roon — its source control doesn't offer it.";
    case "ZoneNotFound":   return "That zone is no longer available.";
    case "OutputNotFound": return "That output is no longer available.";
    case "NotAllowed":     return "Roon wouldn't allow that right now.";
    case "InvalidRequest": return "Roon rejected the request.";
    case "NetworkError":   return "Lost contact with the Roon Core.";
    default:               return null;   // unmapped — pass the raw name through
  }
}
// Whether a failed keyed convenience_switch should be retried as the keyless
// (all-controls) form. Extracted so the rule is testable: only
// SourceControlNotFound qualifies, and only when we actually addressed a key.
// Any other error means Roon FOUND the control and refused on its own terms, and
// retrying as a broadcast would act on outputs the user never tapped.
/** @param {any} roonErrorName @param {any} hadControlKey */
function shouldRetryKeyless(roonErrorName, hadControlKey) {
  return !!hadControlKey && roonErrorName === "SourceControlNotFound";
}

// The live status of one source control, read from the raw cached Output. Pure
// so it can be tested; the route passes outputs[output_id] in.
/** @param {any} output @param {any} control_key @returns {string | null} */
function controlStatusOf(output, control_key) {
  const list = (output && Array.isArray(output.source_controls)) ? output.source_controls : [];
  const sc = list.find((/** @type {any} */ s) => s && s.control_key === control_key);
  return (sc && sc.status) || null;
}

// `toggle_standby` is the only one of the three transport power calls with NO
// documented keyless form, so when a keyed toggle is refused with
// SourceControlNotFound there is no like-for-like retry — we have to pick the
// keyless call that matches what the user meant by pressing Power:
//
//   in standby        -> they meant wake  -> convenience_switch (documented to
//                                            take a device out of standby)
//   selected/deselected -> they meant off -> standby
//
// Anything else returns null and the error is reported instead. Guessing on an
// unknown status is how a Power button turns a device the wrong way.
/** @param {any} status */
function keylessStandbyFallback(status) {
  if (status === "standby") return "wake";
  if (status === "selected" || status === "deselected") return "standby";
  return null;
}

/** @param {any} err */
function roonErrorPayload(err) {
  const name = typeof err === "string" ? err : JSON.stringify(err);
  const text = roonErrorText(name);
  // `error` is what the UI shows; `roon_error` keeps the raw name for support.
  return { error: text || name, roon_error: name };
}

module.exports = { roonErrorText, shouldRetryKeyless, controlStatusOf, keylessStandbyFallback, roonErrorPayload };
