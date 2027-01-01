// @ts-check
"use strict";
/* non-label.js — names a label lookup gives that are no label: an artist's management, a booking agency, a fund. */

const NON_LABEL_RE = /\b(management|agency|agencies|booking|touring|representation|ministry|foundation|fund)\b/i;

/** @param {string} name */
function isLikelyNotALabel(name) {
  return !name || NON_LABEL_RE.test(name);
}

module.exports = { isLikelyNotALabel };
