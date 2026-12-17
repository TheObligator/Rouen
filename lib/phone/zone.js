// @ts-check
"use strict";

// Roon lets a user rename both the zone and output. The Squeezebox source
// still carries the name registered at HELO, even without a control key.
/** @param {any} output @param {string} name */
function hasSource(output, name) {
  return (output?.source_controls || []).some((/** @type {any} */ sc) => sc?.display_name === name);
}

/** Include groups when excluding phones from the list of home speakers.
 * @param {any} zone @param {string} name @param {string} [outputId] */
function containsPhone(zone, name, outputId) {
  return !!name && !!zone && (zone.display_name === name || (zone.outputs || []).some(
    (/** @type {any} */ o) => (outputId && o?.output_id === outputId) || o?.display_name === name || hasSource(o, name)));
}

/** Resolve against the raw Roon subscription before the API filters source controls.
 * An ambiguous match must never send audio or a queue to an arbitrary room.
 * @param {Record<string, any>} zones @param {string} name @param {string} [outputId] */
function zoneNamed(zones, name, outputId) {
  if (!name) return null;
  const list = Object.values(zones || {}).filter(Boolean);
  const matches = outputId
    ? list.filter(z => (z.outputs || []).some((/** @type {any} */ o) => o?.output_id === outputId))
    : list.filter(z => containsPhone(z, name));
  if (matches.length !== 1) return null;
  const zone = matches[0];
  // Keep a grouped phone out of the away picker and automatic transfers.
  return (zone.outputs || []).length > 1 ? null : zone;
}

module.exports = { zoneNamed, containsPhone };
