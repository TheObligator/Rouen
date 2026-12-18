// @ts-check
"use strict";

// Use explicit generation credits. A name such as "Ai", an electronic genre
// or the absence of a biography says nothing about how the recording was made.
function generated(text) {
  const words = String(text || "").normalize("NFKC").toLowerCase()
    .replace(/[\p{Pd}_]+/gu, " ").replace(/\ba\.i\.(?=\s|$)/g, "ai").replace(/\s+/g, " ")
    .replace(/\bnot (?:generated|created|composed|produced|made|written) (?:by|using|with) (?:an? )?(?:ai|artificial intelligence|suno|udio)\b/g, "")
    .replace(/\b(?:ai|artificial intelligence) (?:generated|created|made) (?:album )?(?:artwork|cover art|images?|visuals?|video|art)\b/g, "")
    .replace(/\b(?:no|not|non|without) (?:any )?(?:ai|artificial intelligence)\b/g, "");
  return /\b(?:ai|artificial intelligence) (?:generated|created|composed|produced|made|powered|music|artist|band|singer|vocals?|project|musician|slop)\b/.test(words) ||
    /\b(?:generated|created|composed|produced|made|written) (?:by|using|with) (?:an? )?(?:ai|artificial intelligence|suno|udio)\b/.test(words);
}

function artistFlagged(artist) {
  return generated(artist.disambiguation) || artist.tags.some(tag =>
    tag?.count > 0 && (generated(tag.name) || /^(?:ai|artificial intelligence|suno(?: ai)?|udio)$/i.test(String(tag.name).trim())));
}

// Cache a completed screen by MusicBrainz ID, never a transient failure.
function artistScreen(d) {
  return async id => {
    const key = "radio-ai:" + id;
    const saved = d.get(key, 86400000);
    if (typeof saved?.flagged === "boolean") return saved.flagged;
    const artist = await d.read(id);
    if (artist?.id !== id || !Array.isArray(artist.tags)) throw new Error("Artist tags unavailable");
    const flagged = artistFlagged(artist);
    d.put(key, { flagged });
    return flagged;
  };
}

module.exports = { generated, artistFlagged, artistScreen };
