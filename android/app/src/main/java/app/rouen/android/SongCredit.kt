package app.rouen.android

import androidx.media3.common.MediaMetadata

internal fun songLine(artist: String, album: String): String? =
    listOf(artist.trim(), album.trim()).filter { it.isNotEmpty() }.distinct().joinToString(" · ").ifEmpty { null }

// Some car displays read only artist, others use the display subtitle.
// Keep the original credit separate for library commands and lookups.
internal fun MediaMetadata.Builder.songCredit(artist: String, album: String, status: String? = null): MediaMetadata.Builder {
    val line = status ?: songLine(artist, album)
    return setArtist(line).setSubtitle(line).setAlbumTitle(album.ifEmpty { null }).setAlbumArtist(artist)
}

internal val MediaMetadata.songArtist: CharSequence? get() = albumArtist ?: artist
