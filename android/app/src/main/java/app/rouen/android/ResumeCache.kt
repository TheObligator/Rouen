package app.rouen.android

import android.content.Context
import android.net.Uri
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import java.io.File
import java.util.concurrent.ExecutorService

@UnstableApi
internal class ResumeCache(private val context: Context, private val buffer: ResumeBuffer, private val work: ExecutorService) {
    private val dir = File(context.cacheDir, "resume")

    private var nextSave = 0L
    fun checkpoint(player: Player, roon: RoonPlayer?, session: Any?) {
        val now = android.os.SystemClock.elapsedRealtime()
        if (session == null || !player.isPlaying || now < nextSave) return
        nextSave = now + 10000
        pause(player, roon, session)
    }

    fun pause(player: Player, roon: RoonPlayer?, session: Any?) {
        if (session == null || roon == null || work.isShutdown || player.playbackState != Player.STATE_READY) return
        val server = Prefs.server(context) ?: return
        val prior = Prefs.lastTrack(context) ?: return
        if (!roon.matches(prior) || prior.length <= 0) return
        val track = prior.copy(position = roon.currentPosition)
        val position = player.currentPosition
        Prefs.remember(context, server, track)
        work.execute {
            runCatching { buffer.save(dir, server, session.toString(), track, position) }
                .onFailure { AppLog.line("PLAYER", "Resume buffer unavailable: ${it.javaClass.simpleName}") }
        }
    }

    /** File lookup runs on the cache worker. A download in the UI app uses its existing descriptor bridge. */
    fun source(server: String, track: LastTrack): Pair<Uri, Long>? {
        if (server != Prefs.server(context)) return null
        runCatching { DownloadStore.resumeFile(context, server, track, true) }.getOrNull()?.let {
            return Uri.fromFile(it) to track.position
        }
        runCatching { buffer.load(dir, server, track) }.getOrNull()?.let { return Uri.fromFile(it.first) to it.second }
        runCatching { DownloadStore.resumeFile(context, server, track, false) }.getOrNull()?.let {
            return Uri.fromFile(it) to track.position
        }
        if (!PlaybackBridge.standalone) return null
        val key = DownloadPlan.key(track.album, track.artist)
        val album = runCatching { PlaybackBridge.albums(context, key).singleOrNull() }.getOrNull() ?: return null
        val hit = DownloadStore.resumeTrack(album, track) ?: return null
        return Uri.parse("content://${PlaybackBridge.LIBRARY}/$key/${hit.n}") to track.position
    }
}
