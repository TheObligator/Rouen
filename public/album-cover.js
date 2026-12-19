// @ts-check
/*
 * album-cover.js — the album view's cover (2.0.9-t11).
 *
 * Opening an album after another showed the one before for a moment (the owner, 2026-12-11). The title, artist and
 * tracks were replaced as the view opened, but the cover was only given a new src, and an <img> given a new src keeps
 * painting its old picture until the new one has loaded (the HTML spec's pending request): 330 ms to over a second
 * for an 800px cover from the owner's server. A cover not yet loaded is now hidden until it has loaded or failed; one
 * the browser already holds is complete at once and never hidden, so reopening an album does not blink.
 *
 * window.RouenAlbumCover: show(img, url).
 */
(function () {
  "use strict";

  /** Each image's pending handler, so a newer cover replaces it rather than stacking. */
  const pending = new WeakMap();

  /**
   * Point an <img> at a picture, hidden until that picture is the one painted. Display is the caller's.
   * When [previewUrl] is provided for the SAME album (e.g. its already-cached tile cover), show it immediately
   * if already decoded in cache while [url] upgrades offscreen.
   * @param {HTMLImageElement} img
   * @param {string | null} url  null clears it
   * @param {string | null} [previewUrl]
   */
  function show(img, url, previewUrl) {
    const prev = pending.get(img);
    if (prev) { prev.cancel(); pending.delete(img); }
    if (!url) { img.removeAttribute("src"); img.style.visibility = ""; return; }
    let cancelled = false;
    /** @type {HTMLImageElement | null} */
    let hi = null;
    const done = () => {
      if (cancelled) return;
      img.removeEventListener("load", done);
      img.removeEventListener("error", done);
      pending.delete(img);
      img.style.visibility = "";
    };
    const cancel = () => {
      cancelled = true;
      img.removeEventListener("load", done);
      img.removeEventListener("error", done);
      if (hi) { hi.onload = null; hi.onerror = null; hi = null; }
    };
    pending.set(img, { cancel });
    // Try showing an already-cached lower-res copy of THIS album immediately while the hi-res loads offscreen.
    if (previewUrl && previewUrl !== url) {
      const probe = new Image();
      probe.src = previewUrl;
      if (probe.complete && probe.naturalWidth > 0) {
        img.src = previewUrl;
        img.style.visibility = "";
        hi = new Image();
        hi.onload = () => { if (!cancelled) { img.src = url; pending.delete(img); } };
        hi.onerror = () => { if (!cancelled) pending.delete(img); };
        hi.src = url;
        return;
      }
    }
    img.style.visibility = "hidden";
    img.addEventListener("load", done);
    // A cover that fails shows nothing, as before: the failed request is the one painted, not the old picture.
    img.addEventListener("error", done);
    img.src = url;
    // Already held (the same album reopened): complete now, with no pending request to wait for.
    if (img.complete && img.naturalWidth > 0) done();
  }

  /** @type {any} */ (window).RouenAlbumCover = { show };
})();
