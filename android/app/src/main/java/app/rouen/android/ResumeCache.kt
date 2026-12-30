package app.rouen.android

import android.content.Context
import android.net.Uri
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import java.io.File
import java.util.concurrent.ExecutorService

@UnstableApi
internal class ResumeCache(private val context: Context, private val buffer: ResumeBuffer, private val work: ExecutorService,
                           private val playback: AudibleSession) {
    private var dir = File(context.cacheDir, "resume")

    private var queued = File(context.cacheDir, "resume-next")
    private val heard = HeardSongs(File(context.cacheDir, "heard"), buffer)

    /** What [slot] holds is about to be written over. A finished song goes to [heard] first. */
    private fun setAside(slot: File, server: String, coming: LastTrack) {
        runCatching {
            val held = LastTrack.decode(File(slot, "start.json").takeIf { it.isFile }?.readText(), server) ?: return
            if (!held.sameOccurrence(coming) && heard.keep(slot, server)) ResumeTrace.record("Kept a finished song")
        }.onFailure { ResumeTrace.record("finished song not kept") }
    }

    // File worker only. Both paths are searched after process death. Exchange
    // their roles without moving an open file or reading the whole clip.
    private fun read(slot: File, server: String, song: LastTrack) =
        runCatching { buffer.load(slot, server, song) }.getOrNull()

    private fun promote(server: String, song: LastTrack): Boolean {
        val clip = read(queued, server, song) ?: return false
        if (clip.duration - clip.offset < song.length - song.position - 1000) return false
        val previous = dir
        dir = queued
        queued = previous
        setAside(queued, server, song)
        ResumeTrace.record("Promoted cached successor")
        return true
    }

    private var nextSave = 0L

    fun saveNext(server: String, entry: NextSong.Entry) {
        if (work.isShutdown || server != Prefs.server(context)) return
        val window = buffer.window(entry.session) ?: return
        work.execute {
            runCatching {
                if (server != Prefs.server(context) ||
                    DownloadStore.resumeFile(context, server, entry.track, true) != null) return@execute
                val current = Prefs.lastTrack(context)
                if (current != null && !entry.track.sameOccurrence(current)) promote(server, current)
                setAside(queued, server, entry.track)
                window.save(queued, server, entry.session, entry.track, entry.position)
            }.onFailure { ResumeTrace.record("next recording unavailable") }
        }
    }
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
        val position = player.currentPosition
        val sample = playback.rendered(position, android.os.SystemClock.elapsedRealtime())
        val confirmed = sample?.takeIf { it.matches(prior) && it.occurrence == prior.occurrence && playback.id == session }
        val track = prior.copy(position = confirmed?.position ?: roon.currentPosition)
        Prefs.remember(context, server, track)
        val window = buffer.window(session.toString()) ?: return
        work.execute {
            runCatching {
                if (server != Prefs.server(context)) return@execute
                val existing = read(dir, server, track)
                if (existing != null && existing.duration - existing.offset >= track.length - track.position - 1000) return@execute
                if (promote(server, track)) return@execute
                setAside(dir, server, track)
                window.save(dir, server, session.toString(), track, position)
            }
                .onFailure { AppLog.line("PLAYER", "Resume buffer unavailable: ${it.javaClass.simpleName}") }
        }
    }

    data class Audio(val uri: Uri, val start: Long, val duration: Long, val kind: String)

    /** File lookup runs on the cache worker. A download in the UI app uses its existing descriptor bridge. */
    fun source(server: String, track: LastTrack): Audio? {
        if (server != Prefs.server(context)) return null
        runCatching { DownloadStore.resumeFile(context, server, track, true) }.getOrNull()?.let {
            return Audio(Uri.fromFile(it), track.position, track.length, "album")
        }
        runCatching { DownloadStore.resumeFile(context, server, track, false) }.getOrNull()?.let {
            return Audio(Uri.fromFile(it), track.position, track.length, "manual")
        }
        if (PlaybackBridge.standalone) shared(context, track)?.let { return it }
        val slots = listOf(dir, queued).map { slot -> { buffer.load(slot, server, track) } } + { heard.load(server, track) }
        return slots.mapNotNull { load ->
            runCatching(load).onFailure { ResumeTrace.record("clip read failed") }.getOrNull()
        }.maxByOrNull { it.duration - it.offset }?.let {
            Audio(Uri.fromFile(it.file), it.offset, it.duration, when (it.file.parentFile) { queued -> "next"; dir -> "clip"; else -> "heard" })
        }
    }

    private fun shared(context: Context, track: LastTrack): Audio? {
        val key = DownloadPlan.key(track.album, track.artist)
        val album = runCatching { PlaybackBridge.albums(context, key).singleOrNull() }.getOrNull() ?: return null
        val hit = DownloadStore.resumeTrack(album, track) ?: return null
        return Audio(Uri.parse("content://${PlaybackBridge.LIBRARY}/$key/${hit.n}"), track.position, track.length, "shared")
    }
}
