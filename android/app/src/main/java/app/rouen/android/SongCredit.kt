package app.rouen.android

import androidx.media3.common.MediaMetadata

private val creditSpaces = Regex("""[\s\p{Z}]+""")
private val insideWord = Regex("""(?<=[\p{L}\p{N}])[-/‐](?=[\p{L}\p{N}])""")

// The host chooses its own width and line count. Keep short credits together,
// leave longer ones breakable at spaces, and discourage splits like "AC/ DC".
// Never force a newline on a one-line dashboard.
private fun wrapCredit(text: String): String {
    val compact = if (text.codePointCount(0, text.length) <= 12) text.replace(' ', '\u00a0') else text
    return insideWord.replace(compact) { it.value + "\u2060" }
}

internal fun songLine(artist: String, album: String): String? =
    listOf(artist, album).map { creditSpaces.replace(it, " ").trim() }
        .filter { it.isNotEmpty() }.distinct()
        .joinToString("\u00a0· ", transform = ::wrapCredit).ifEmpty { null }

// Some car displays read only artist, others use the display subtitle.
// Keep the original credit separate for library commands and lookups.
internal fun MediaMetadata.Builder.songCredit(artist: String, album: String, status: String? = null): MediaMetadata.Builder {
    val line = status ?: songLine(artist, album)
    return setArtist(line).setSubtitle(line).setAlbumTitle(album.ifEmpty { null }).setAlbumArtist(artist)
}

internal val MediaMetadata.songArtist: CharSequence? get() = albumArtist ?: artist
