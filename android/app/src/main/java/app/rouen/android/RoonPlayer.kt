package app.rouen.android

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.FlagSet
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.source.ForwardingTimeline
import java.lang.reflect.InvocationHandler
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import kotlin.math.abs
import org.json.JSONObject

/**
 * The player as the media session sees it: the notification, the lock screen, headsets and
 * Bluetooth (dev/design/android-app.md §4.10, `POST /api/phone/control`).
 *
 *  - **Its buttons ask Roon, not ExoPlayer.** play, pause, stop, next and previous go to [ask]
 *    (the control route). Roon then sends the matching command back over the commands poll,
 *    and PlayerService applies it to ExoPlayer, so Roon keeps the queue and the state.
 *  - **Next and previous are always offered**, though ExoPlayer holds one item (the session).
 *  - **It shows what Roon shows** ([setNow], from `/api/phone/now`): title, artist, album and
 *    cover, and the track's length and position rather than the session stream's.
 *  - **It says when Rouen can't be reached** ([setUnreachable], §4.15), in the artist's place, as
 *    Mandarin's notification says "Can't reach Mandarin".
 *
 * **Offline ([local], v1.9.72-t31, §4.19)** it is the phone's own player, playing downloaded albums: its buttons,
 * metadata and positions are ExoPlayer's, and Roon is not asked.
 *
 * Media3's session reads available commands and metadata from the values its listeners are
 * handed as well as from the getters, so each listener is wrapped ([proxyFor]) to hand it
 * this player's own.
 */
@OptIn(UnstableApi::class)
class RoonPlayer private constructor(
    private val route: Route,
    private val media: (JSONObject) -> Unit = {},
    private val ask: (String) -> Unit
) : ForwardingPlayer(route.player) {
    constructor(inner: Player, media: (JSONObject) -> Unit = {}, ask: (String) -> Unit) :
        this(Route(inner), media, ask)

    private val inner get() = route.current

    // Keep the same session, song identity, custom commands and controller
    // listeners. ForwardingPlayer otherwise permanently captures its first decoder.
    private class Route(var current: Player) {
        val player = Proxy.newProxyInstance(Player::class.java.classLoader, arrayOf(Player::class.java)) { self, method, args ->
            when (method.name) {
                "equals" -> args?.firstOrNull() === self
                "hashCode" -> System.identityHashCode(self)
                else -> try { method.invoke(current, *(args ?: emptyArray())) }
                catch (e: InvocationTargetException) { throw e.targetException }
            }
        } as Player
    }

    internal fun follow(player: Player, anchor: Long) {
        if (inner === player) return
        val wasPlaying = isPlaying
        val wasReady = playWhenReady
        val state = playbackState
        val listeners = proxies.values.toList()
        for (listener in listeners) super.removeListener(listener)
        route.current = player
        sampleStreamMs = anchor
        for (listener in listeners) super.addListener(listener)
        val events = Player.Events(FlagSet.Builder()
            .add(Player.EVENT_TIMELINE_CHANGED)
            .addIf(Player.EVENT_PLAY_WHEN_READY_CHANGED, playWhenReady != wasReady)
            .addIf(Player.EVENT_IS_PLAYING_CHANGED, wasPlaying != isPlaying)
            .addIf(Player.EVENT_PLAYBACK_STATE_CHANGED, state != playbackState).build())
        for (listener in listeners) {
            listener.onTimelineChanged(currentTimeline, Player.TIMELINE_CHANGE_REASON_SOURCE_UPDATE)
            if (playWhenReady != wasReady) listener.onPlayWhenReadyChanged(playWhenReady, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
            if (wasPlaying != isPlaying) listener.onIsPlayingChanged(isPlaying)
            if (state != playbackState) listener.onPlaybackStateChanged(playbackState)
            listener.onEvents(this, events)
        }
    }

    /** What Roon shows for this phone's zone. */
    data class Now(
        val title: String,
        val artist: String,
        val album: String,
        val progress: TrackProgress,
        val art: ByteArray?,
        val controls: TrackControls? = null,
        val imageKey: String = "",
        val occurrence: String = ""
    ) {
        fun sameSong(previous: Now?): Boolean =
            previous != null && title == previous.title && artist == previous.artist && album == previous.album &&
                (occurrence.isBlank() || previous.occurrence.isBlank() || occurrence == previous.occurrence) &&
                (controls == null || previous.controls == null || controls.track == previous.controls.track)

        /** The first stream sample often arrives before its cover. Never borrow from a different song. */
        fun withArtworkFrom(previous: Now?): Now {
            if (art != null || previous?.art == null || title.isBlank()) return this
            if (title != previous.title || artist != previous.artist || album != previous.album) return this
            if (imageKey.isNotBlank() && previous.imageKey.isNotBlank() && imageKey != previous.imageKey) return this
            return copy(art = previous.art)
        }
    }

    // Media3 compares entire items to detect transitions. Keep artwork and temporary
    // status text in live metadata so they cannot look like another song.
    private var songItem: MediaItem? = null
    private var songNumber = 0L
    private var sampleStreamMs = 0L
    fun rebasePreview(start: Long) { sampleStreamMs = start }
    private var starting = false
    val isStarting get() = starting

    // Android Auto reads both the legacy playback state and Media3 listener events.
    // Only the session sees the pending tap. The actual decoder remains paused.
    fun starting(value: Boolean) {
        if (starting == value) return
        starting = value
        now?.let { publish(it) }
        val events = Player.Events(FlagSet.Builder().addAll(
            Player.EVENT_PLAY_WHEN_READY_CHANGED, Player.EVENT_PLAYBACK_STATE_CHANGED).build())
        for (listener in proxies.values.toList()) {
            listener.onPlayWhenReadyChanged(playWhenReady, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
            listener.onPlaybackStateChanged(playbackState)
            listener.onEvents(this, events)
        }
    }

    override fun getPlayWhenReady() = starting || super.getPlayWhenReady()
    override fun getPlaybackState() = if (starting) Player.STATE_BUFFERING else super.getPlaybackState()

    private var now: Now? = null
    internal fun matches(track: LastTrack) = now?.let {
        it.title == track.title && it.artist == track.artist && it.album == track.album &&
            (it.imageKey.isBlank() || track.image.isBlank() || it.imageKey == track.image)
    } == true
    internal fun snapshot() = now
    private var latestSample: Now? = null
    private var metadata: MediaMetadata? = null
    /** Said in the artist's place while Rouen can't be reached (null: it can). */
    private var unreachable: String? = null
    private val proxies = LinkedHashMap<Player.Listener, Player.Listener>()

    /** Playing the phone's own files, offline (main thread): the player is ExoPlayer's own, Roon is not asked. */
    var local = false
        set(on) {
            if (field == on) return
            if (!on) {
                // The continuous stream must never inherit a downloaded album's repeat or shuffle.
                inner.repeatMode = Player.REPEAT_MODE_OFF
                inner.shuffleModeEnabled = false
            }
            field = on
            clearNow()
            notifyControls()
        }

    /** Show [n] (main thread). */
    fun setNow(n: Now, artworkOwner: Now = n) {
        val before = currentPosition
        val previous = controls
        val oldItem = currentMediaItem
        val stream = inner.currentMediaItem
        val transition = !local && stream != null &&
            (stream.mediaId == "cached-start" || stream.mediaId.startsWith("rouen-session-")) &&
            (songItem == null || !n.sameSong(now))
        if (transition) {
            val info = MediaMetadata.Builder().setTitle(n.title).songCredit(n.artist, n.album).build()
            val id = if (stream.mediaId == "cached-start") stream.mediaId else "${stream.mediaId}/song/${++songNumber}"
            songItem = MediaItem.Builder().setMediaId(id)
                .setMediaMetadata(info).build()
        }
        sampleStreamMs = inner.currentPosition
        latestSample = artworkOwner
        val display = n.withArtworkFrom(now)
        now = display
        val changed = publish(display, transition)
        if (controls != previous) notifyControls()
        // A new track, or Roon seeking: the lock screen is told where it is now.
        val after = currentPosition
        if (transition || changed || abs(after - before) > JUMP_MS) {
            val old = positionInfo(before, oldItem)
            val new = positionInfo(after, currentMediaItem)
            val reason = if (transition && oldItem != null) Player.DISCONTINUITY_REASON_AUTO_TRANSITION
                else Player.DISCONTINUITY_REASON_INTERNAL
            for (l in proxies.values.toList()) l.onPositionDiscontinuity(old, new, reason)
        }
    }

    /** Loading the cover can take seconds. Never let it reset progress or overwrite a newer song. */
    fun setCover(sample: Now, art: ByteArray) {
        if (latestSample !== sample) return
        // The request can predate the decoder's corrected position.
        val updated = now?.copy(art = art) ?: return
        now = updated
        publish(updated)
    }

    /** [text] said in the artist's place while Rouen can't be reached, or (null) what Roon shows again (main thread). */
    fun setUnreachable(text: String?) {
        if (text == unreachable) return
        unreachable = text
        notifyControls()
        now?.let { publish(it) }
    }

    /** [n]'s metadata, Rouen out of reach said in it, handed to the listeners when it changed; whether it did. */
    private fun publish(n: Now, transition: Boolean = false): Boolean {
        val md = MediaMetadata.Builder()
            .setTitle(n.title.ifEmpty { null })
            .songCredit(n.artist, n.album, if (starting) "Starting playback…" else unreachable)
            .setDurationMs(n.progress.durationMs.takeIf { it > 0 })
            .setArtworkData(n.art, if (n.art != null) MediaMetadata.PICTURE_TYPE_FRONT_COVER else null)
            .build()
        val changed = md != metadata
        metadata = md
        if (changed || transition) notifySong(transition, changed)
        return changed
    }

    // Retire the old actions immediately. A replacement stream can keep the
    // current title and item visible until its first metadata sample arrives.
    fun clearNow(keepDisplay: Boolean = false) {
        if (now == null && metadata == null) return
        latestSample = null
        now = null
        if (keepDisplay) {
            notifyControls()
            return
        }
        metadata = null
        songItem = null
        notifyControls()
        notifySong(false, true)
    }

    // ExoPlayer sees one continuous stream. Publish the song to both the platform
    // media session and Media3 controllers without replacing the decoder's source.
    private fun notifySong(transition: Boolean, changed: Boolean) {
        val timeline = if (transition || now == null) currentTimeline else null
        val events = Player.Events(FlagSet.Builder()
            .addIf(Player.EVENT_TIMELINE_CHANGED, timeline != null)
            .addIf(Player.EVENT_MEDIA_ITEM_TRANSITION, transition)
            .addIf(Player.EVENT_MEDIA_METADATA_CHANGED, changed).build())
        for (l in proxies.values.toList()) {
            if (timeline != null) l.onTimelineChanged(timeline, Player.TIMELINE_CHANGE_REASON_SOURCE_UPDATE)
            if (transition) l.onMediaItemTransition(songItem, Player.MEDIA_ITEM_TRANSITION_REASON_AUTO)
            if (changed) l.onMediaMetadataChanged(mediaMetadata)
            l.onEvents(this, events)
        }
    }

    // ---- The buttons: asked of Roon --------------------------------------------------------

    override fun play() = if (local) super.play() else ask("play")
    internal var cancelLocalResume: () -> Unit = {}
    override fun pause() = if (local) { cancelLocalResume(); super.pause() } else ask("pause")
    override fun setPlayWhenReady(playWhenReady: Boolean) =
        if (local) {
            if (!playWhenReady) cancelLocalResume()
            super.setPlayWhenReady(playWhenReady)
        } else ask(if (playWhenReady) "play" else "pause")
    override fun stop() = if (local) super.stop() else ask("stop")
    override fun seekToNext() = if (local) super.seekToNext() else ask("next")
    override fun seekToNextMediaItem() = if (local) super.seekToNextMediaItem() else ask("next")
    override fun seekToPrevious() = if (local) super.seekToPrevious() else ask("previous")
    override fun seekToPreviousMediaItem() = if (local) super.seekToPreviousMediaItem() else ask("previous")

    val albumReady: Boolean get() = local || controls != null
    private val controls: TrackControls? get() = if (local || unreachable != null) null else now?.controls
    private val canSeek: Boolean get() = controls?.seekable == true && roonLength() != null

    private fun notifyControls() {
        for (l in proxies.values.toList()) {
            l.onAvailableCommandsChanged(availableCommands)
            l.onShuffleModeEnabledChanged(shuffleModeEnabled)
            l.onRepeatModeChanged(repeatMode)
        }
    }

    override fun seekTo(positionMs: Long) {
        if (local) return super.seekTo(positionMs)
        if (!canSeek || positionMs < 0) return
        val sample = now ?: return
        val c = sample.controls ?: return
        val length = sample.progress.durationMs
        val target = positionMs.coerceAtMost(length - 1)
        media(c.request("seek", target / 1000.0))
        // Consecutive jumps start from the requested position until Roon reports the result.
        setNow(sample.copy(progress = TrackProgress(length, target)))
    }

    override fun seekTo(mediaItemIndex: Int, positionMs: Long) {
        if (local) super.seekTo(mediaItemIndex, positionMs)
        else if (mediaItemIndex == currentMediaItemIndex) seekTo(positionMs)
    }

    override fun seekToDefaultPosition(mediaItemIndex: Int) { if (local) super.seekToDefaultPosition(mediaItemIndex) }
    override fun getSeekBackIncrement(): Long = if (local) super.getSeekBackIncrement() else TrackControls.JUMP_MS
    override fun getSeekForwardIncrement(): Long = if (local) super.getSeekForwardIncrement() else TrackControls.JUMP_MS
    override fun seekBack() = if (local) super.seekBack() else seekTo((currentPosition - seekBackIncrement).coerceAtLeast(0))
    override fun seekForward() = if (local) super.seekForward() else seekTo(currentPosition + seekForwardIncrement)

    override fun getShuffleModeEnabled(): Boolean = if (local) super.getShuffleModeEnabled() else controls?.shuffle == true
    override fun setShuffleModeEnabled(enabled: Boolean) {
        if (local) return super.setShuffleModeEnabled(enabled)
        val c = controls ?: return
        media(c.request("shuffle", enabled))
        now = now?.copy(controls = c.copy(shuffle = enabled))
        notifyControls()
    }

    override fun getRepeatMode(): Int = if (local) super.getRepeatMode() else controls?.repeatMode ?: Player.REPEAT_MODE_OFF
    override fun setRepeatMode(mode: Int) {
        if (local) return super.setRepeatMode(mode)
        val c = controls ?: return
        val loop = TrackControls.loopFor(mode) ?: return
        media(c.request("loop", loop))
        now = now?.copy(controls = c.copy(loop = loop))
        notifyControls()
    }

    // ---- Items set by a controller (Android Auto, §4.24): CarLibrary has already started what was tapped -----------

    /**
     * Items a controller sets are not taken: in Roon's hands the player holds Roon's session, and CarLibrary answers a
     * tap in the car with the item already playing (Roon's session, or the first of a download LocalPlay started). Only
     * items other than the one playing, while the phone plays its own, reach the player.
     */
    private fun keep(items: List<MediaItem>): Boolean = !local || items.all { it.mediaId == currentMediaItem?.mediaId }

    override fun setMediaItem(mediaItem: MediaItem) { if (!keep(listOf(mediaItem))) super.setMediaItem(mediaItem) }
    override fun setMediaItem(mediaItem: MediaItem, startPositionMs: Long) {
        if (!keep(listOf(mediaItem))) super.setMediaItem(mediaItem, startPositionMs)
    }
    override fun setMediaItem(mediaItem: MediaItem, resetPosition: Boolean) {
        if (!keep(listOf(mediaItem))) super.setMediaItem(mediaItem, resetPosition)
    }
    override fun setMediaItems(mediaItems: MutableList<MediaItem>) { if (!keep(mediaItems)) super.setMediaItems(mediaItems) }
    override fun setMediaItems(mediaItems: MutableList<MediaItem>, resetPosition: Boolean) {
        if (!keep(mediaItems)) super.setMediaItems(mediaItems, resetPosition)
    }
    override fun setMediaItems(mediaItems: MutableList<MediaItem>, startIndex: Int, startPositionMs: Long) {
        if (!keep(mediaItems)) super.setMediaItems(mediaItems, startIndex, startPositionMs)
    }

    /** Preparing the stream is PlayerService's, on Roon's command; a play button's prepare is not needed. */
    override fun prepare() { if (local) super.prepare() }

    override fun seekToDefaultPosition() { if (local) super.seekToDefaultPosition() }

    override fun getAvailableCommands(): Player.Commands = if (local) super.getAvailableCommands() else roonCommands()

    private fun roonCommands(): Player.Commands = super.getAvailableCommands().buildUpon()
        .removeAll(
            Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
            Player.COMMAND_SEEK_TO_DEFAULT_POSITION,
            Player.COMMAND_SEEK_TO_MEDIA_ITEM,
            Player.COMMAND_SEEK_BACK,
            Player.COMMAND_SEEK_FORWARD,
            Player.COMMAND_SET_SPEED_AND_PITCH,
            Player.COMMAND_SET_SHUFFLE_MODE,
            Player.COMMAND_SET_REPEAT_MODE,
            Player.COMMAND_CHANGE_MEDIA_ITEMS,
            Player.COMMAND_SET_PLAYLIST_METADATA,
            Player.COMMAND_SET_TRACK_SELECTION_PARAMETERS,
            Player.COMMAND_SET_VOLUME
        )
        .addIf(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM, canSeek)
        .addIf(Player.COMMAND_SEEK_BACK, canSeek)
        .addIf(Player.COMMAND_SEEK_FORWARD, canSeek)
        .addIf(Player.COMMAND_SET_SHUFFLE_MODE, controls != null)
        .addIf(Player.COMMAND_SET_REPEAT_MODE, controls != null)
        .addAll(
            Player.COMMAND_PLAY_PAUSE,
            Player.COMMAND_STOP,
            Player.COMMAND_SEEK_TO_NEXT,
            Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
            Player.COMMAND_SEEK_TO_PREVIOUS,
            Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
            // Android Auto plays by setting an item (§4.24): CarLibrary does the playing, the item is then ignored.
            Player.COMMAND_SET_MEDIA_ITEM
        )
        .build()

    override fun isCommandAvailable(command: Int): Boolean = availableCommands.contains(command)

    // ---- What is shown: Roon's track, not the session stream -----------------------------

    override fun getCurrentMediaItem(): MediaItem? = songItem ?: inner.currentMediaItem

    override fun getMediaItemAt(index: Int): MediaItem =
        if (index == currentMediaItemIndex) songItem ?: inner.getMediaItemAt(index) else inner.getMediaItemAt(index)

    override fun getCurrentTimeline(): Timeline {
        val source = inner.currentTimeline
        val item = songItem ?: return source
        val current = currentMediaItemIndex
        return object : ForwardingTimeline(source) {
            override fun getWindow(index: Int, window: Timeline.Window, projectionUs: Long): Timeline.Window {
                super.getWindow(index, window, projectionUs)
                if (index == current) window.mediaItem = item
                return window
            }
        }
    }

    override fun getMediaMetadata(): MediaMetadata = (if (local) null else metadata) ?: super.getMediaMetadata()
    // Media3 hides the duration and position of live streams from Android Auto.
    // The transport may be continuous even when the current song has a known duration.
    override fun isCurrentMediaItemLive(): Boolean = roonLength() == null && super.isCurrentMediaItemLive()
    override fun getDuration(): Long = roonLength() ?: super.getDuration()
    override fun getContentDuration(): Long = roonLength() ?: super.getContentDuration()
    override fun getCurrentPosition(): Long = roonPosition() ?: super.getCurrentPosition()
    override fun getContentPosition(): Long = roonPosition() ?: super.getContentPosition()
    override fun getBufferedPosition(): Long = roonPosition() ?: super.getBufferedPosition()
    override fun getContentBufferedPosition(): Long = roonPosition() ?: super.getContentBufferedPosition()
    override fun getTotalBufferedDuration(): Long = if (roonPosition() != null) 0L else super.getTotalBufferedDuration()
    override fun getBufferedPercentage(): Int {
        val length = roonLength() ?: return super.getBufferedPercentage()
        return ((roonPosition() ?: 0L) * 100 / length).toInt()
    }
    override fun isCurrentMediaItemSeekable(): Boolean = if (local) super.isCurrentMediaItemSeekable() else canSeek

    private fun roonLength(): Long? = if (local) null else now?.progress?.durationMs?.takeIf { it > 0 }

    private fun roonPosition(): Long? {
        if (local) return null
        val n = now ?: return null
        return n.progress.positionAt(sampleStreamMs, inner.currentPosition)
    }

    private fun positionInfo(positionMs: Long, item: MediaItem?): Player.PositionInfo {
        val timeline = inner.currentTimeline
        var windowUid: Any? = null
        var periodUid: Any? = null
        if (!timeline.isEmpty) {
            windowUid = timeline.getWindow(inner.currentMediaItemIndex, Timeline.Window()).uid
            periodUid = timeline.getPeriod(inner.currentPeriodIndex, Timeline.Period(), true).uid
        }
        return Player.PositionInfo(
            windowUid, inner.currentMediaItemIndex, item, periodUid, inner.currentPeriodIndex,
            positionMs, positionMs, C.INDEX_UNSET, C.INDEX_UNSET
        )
    }

    // ---- Listeners: handed this player's commands and metadata ---------------------------

    override fun addListener(listener: Player.Listener) {
        super.addListener(proxies.getOrPut(listener) { proxyFor(listener) })
    }

    override fun removeListener(listener: Player.Listener) {
        val proxy = proxies.remove(listener) ?: return
        super.removeListener(proxy)
    }

    /**
     * [target], except that the available commands and the metadata it is handed are this
     * player's. A dynamic proxy, so every other callback (Player.Listener's are all default
     * methods, and grow between Media3 versions) reaches [target] unchanged.
     */
    private fun proxyFor(target: Player.Listener): Player.Listener {
        lateinit var self: Player.Listener
        val handler = InvocationHandler { _, method, args ->
            when (method.name) {
                "equals" -> args?.getOrNull(0) === self
                "hashCode" -> System.identityHashCode(self)
                "toString" -> "RoonPlayer listener for $target"
                "onPlaybackStateChanged" -> { target.onPlaybackStateChanged(playbackState); null }
                "onPlayWhenReadyChanged" -> { target.onPlayWhenReadyChanged(playWhenReady, args!![1] as Int); null }
                "onAvailableCommandsChanged" -> { target.onAvailableCommandsChanged(availableCommands); null }
                "onRepeatModeChanged" -> { target.onRepeatModeChanged(repeatMode); null }
                "onShuffleModeEnabledChanged" -> { target.onShuffleModeEnabledChanged(shuffleModeEnabled); null }
                "onTimelineChanged" -> { target.onTimelineChanged(currentTimeline, args!![1] as Int); null }
                "onMediaItemTransition" -> { target.onMediaItemTransition(currentMediaItem, args!![1] as Int); null }
                "onMediaMetadataChanged" -> { target.onMediaMetadataChanged(mediaMetadata); null }
                else -> try {
                    method.invoke(target, *(args ?: emptyArray()))
                } catch (e: InvocationTargetException) {
                    throw e.targetException
                }
            }
        }
        self = Proxy.newProxyInstance(Player.Listener::class.java.classLoader, arrayOf(Player.Listener::class.java), handler) as Player.Listener
        return self
    }

    companion object {
        private const val JUMP_MS = 2_000L
    }
}
