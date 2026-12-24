package app.rouen.android

import android.os.Bundle
import androidx.annotation.OptIn
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton
import androidx.media3.session.MediaLibraryService.MediaLibrarySession
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionError
import androidx.media3.session.SessionResult
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

/** Offer explicit buttons to car hosts that only render custom actions alongside play and track changes. */
@OptIn(UnstableApi::class)
abstract class CarControls : MediaLibrarySession.Callback {
    enum class AlbumState {
        UNKNOWN, UNAVAILABLE, AVAILABLE, SENDING, WAITING, SAVED;

        companion object {
            fun fromLibrary(state: String?, service: String? = null) = when (state) {
                "in-library" -> SAVED
                "waiting" -> WAITING
                "none", "not-taken" -> if (service == "tidal" || service == "qobuz") AVAILABLE else UNAVAILABLE
                else -> UNKNOWN
            }
        }
    }

    protected abstract fun checkAlbum(title: String, artist: String, done: (AlbumState) -> Unit)
    private var albumState = AlbumState.UNKNOWN
    private var onSave: ((String, String, AlbumState) -> Unit)? = null
    protected fun saveChanged(title: String, artist: String, state: AlbumState) {
        onSave?.invoke(title, artist, state)
    }
    protected abstract fun albumCommand(player: Player, action: String): ListenableFuture<SessionResult>

    private fun albumController(session: MediaSession, controller: MediaSession.ControllerInfo) =
        session.isAutoCompanionController(controller) || session.isAutomotiveController(controller) ||
            session.isMediaNotificationController(controller) || controller.uid == android.os.Process.myUid()

    override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
        val commands = MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon()
        for (action in actions.keys) commands.add(SessionCommand(action, Bundle.EMPTY))
        if (albumController(session, controller)) for (album in albums) commands.add(album.command)
        for (command in dimCommands.values) commands.add(command)
        return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
            .setAvailableSessionCommands(commands.build()).build()
    }

    override fun onCustomCommand(
        session: MediaSession, controller: MediaSession.ControllerInfo, customCommand: SessionCommand, args: Bundle
    ): ListenableFuture<SessionResult> {
        // A delayed tap on a dim icon must stay inert even after the real action becomes available.
        if (customCommand in dimCommands.values) return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
        val p = session.player
        albums.firstOrNull { it.command.customAction == customCommand.customAction }?.let {
            if (!albumController(session, controller) || !available(p, it)) return Futures.immediateFuture(SessionResult(SessionError.ERROR_INVALID_STATE))
            // The platform drops disabled custom actions. These dimmed indicators never write.
            if (it.action == "saved" || it.action == "saving") return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
            return albumCommand(p, it.action)
        }
        val command = actions[customCommand.customAction]
        if (command == null || !p.isCommandAvailable(command)) {
            return Futures.immediateFuture(SessionResult(SessionError.ERROR_NOT_SUPPORTED))
        }
        when (command) {
            Player.COMMAND_SEEK_BACK -> p.seekBack()
            Player.COMMAND_SEEK_FORWARD -> p.seekForward()
            Player.COMMAND_SET_SHUFFLE_MODE -> p.shuffleModeEnabled = !p.shuffleModeEnabled
            Player.COMMAND_SET_REPEAT_MODE -> p.repeatMode = when (p.repeatMode) {
                Player.REPEAT_MODE_OFF -> Player.REPEAT_MODE_ALL
                Player.REPEAT_MODE_ALL -> Player.REPEAT_MODE_ONE
                else -> Player.REPEAT_MODE_OFF
            }
        }
        return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
    }

    companion object {
        private const val BACK = "app.rouen.android.BACK_10"
        private const val FORWARD = "app.rouen.android.FORWARD_10"
        private const val SHUFFLE = "app.rouen.android.SHUFFLE"
        private const val REPEAT = "app.rouen.android.REPEAT"
        private val actions = mapOf(
            BACK to Player.COMMAND_SEEK_BACK, FORWARD to Player.COMMAND_SEEK_FORWARD,
            SHUFFLE to Player.COMMAND_SET_SHUFFLE_MODE, REPEAT to Player.COMMAND_SET_REPEAT_MODE
        )

        private val dimIcons = mapOf(
            BACK to R.drawable.skip_back_10_dim, FORWARD to R.drawable.skip_forward_10_dim,
            SHUFFLE to R.drawable.shuffle_off_dim, REPEAT to R.drawable.repeat_off_dim,
            "skip" to R.drawable.album_skip_dim, "ban" to R.drawable.song_ban_dim,
            "add" to R.drawable.album_add_dim, "remove" to R.drawable.album_exclude_dim
        )
        private val dimCommands = dimIcons.keys.associateWith {
            SessionCommand("app.rouen.android.DIM_" + it.substringAfterLast('.').uppercase(), Bundle.EMPTY)
        }

        private class Album(val action: String, val label: String, val icon: Int) {
            val command = SessionCommand(if (action == "ban") "app.rouen.android.BAN_SONG" else "app.rouen.android.${action.uppercase()}_ALBUM", Bundle.EMPTY)
        }
        private val albums = listOf(
            Album("skip", "Skip album", R.drawable.album_skip),
            Album("ban", "Ban and skip song in Roon", R.drawable.song_ban),
            Album("add", "Add album to Roon library", R.drawable.album_add),
            Album("saved", "Album saved in Roon library", R.drawable.album_add_dim),
            Album("saving", "Saving album to Roon library", R.drawable.album_add_dim),
            Album("remove", "Remove album and exclude from radio", R.drawable.album_exclude)
        )

    }

    private fun available(p: Player, album: Album): Boolean {
        val r = p as? RoonPlayer ?: return false
        if (!r.albumReady || (r.local && album.action == "add")) return false
        when (album.action) {
            "ban" -> if (r.local || p.mediaMetadata.title.isNullOrBlank()) return false
            "add" -> if (albumState != AlbumState.AVAILABLE) return false
            "saved" -> if (albumState != AlbumState.SAVED) return false
            "saving" -> if (albumState != AlbumState.SENDING && albumState != AlbumState.WAITING) return false
            "remove" -> if (albumState == AlbumState.UNKNOWN) return false
        }
        val md = p.mediaMetadata
        return !md.albumTitle.isNullOrBlank() && !md.songArtist.isNullOrBlank()
    }

    private var detachListener: (() -> Unit)? = null

    fun detach() {
        detachListener?.invoke()
        detachListener = null
        onSave = null
        albumState = AlbumState.UNKNOWN
    }

    fun replacePlayer(session: MediaSession, replacement: RoonPlayer) {
        val previous = session.player
        val same = previous is RoonPlayer && previous.local == replacement.local &&
            replacement.snapshot()?.sameSong(previous.snapshot()) == true
        val carry = if (same) albumState else AlbumState.UNKNOWN
        session.setPlayer(replacement)
        attach(session, carry)
    }

    fun attach(session: MediaSession, carry: AlbumState = AlbumState.UNKNOWN) {
        detach()
        var active = true
        val player = session.player
        val listener = object : Player.Listener {
            private var last: List<CommandButton>? = null
            private var identity: Triple<String, String, Boolean>? = null
            private var generation = 0
            private val handler = android.os.Handler(player.applicationLooper)
            private val delays = longArrayOf(2000, 5000, 15000, 60000, 105000)
            private fun lookup(key: Triple<String, String, Boolean>, attempt: Int = 0) {
                val request = ++generation
                checkAlbum(key.first, key.second) { state ->
                    if (active && generation == request && session.player === player) {
                        // Losing the network during confirmation does not undo a sent save.
                        if (state != AlbumState.UNKNOWN || albumState != AlbumState.WAITING) albumState = state
                        publish()
                        if (state == AlbumState.UNKNOWN || state == AlbumState.WAITING) retry(key, attempt, state)
                    }
                }
            }
            private fun retry(key: Triple<String, String, Boolean>, attempt: Int, state: AlbumState = AlbumState.WAITING) {
                // Roon can take three minutes to confirm or reject a library addition.
                val delay = if (state == AlbumState.UNKNOWN) delays[minOf(attempt, 3)] else delays.getOrNull(attempt) ?: return
                handler.postDelayed({ if (active && identity == key) lookup(key, attempt + 1) }, delay)
            }
            fun saveStatus(title: String, artist: String, state: AlbumState) {
                val key = identity ?: return
                if (!active || key.first != title || key.second != artist || key.third) return
                ++generation
                cancelRetry()
                albumState = state
                publish()
                if (state == AlbumState.WAITING) retry(key, 0)
            }
            fun cancelRetry() = handler.removeCallbacksAndMessages(null)
            fun update() {
                if (!active || session.player !== player) return
                val md = player.mediaMetadata
                val r = player as? RoonPlayer
                val key = if (r?.albumReady == true && !md.albumTitle.isNullOrBlank() && !md.songArtist.isNullOrBlank())
                    Triple(md.albumTitle.toString(), md.songArtist.toString(), r.local) else null
                if (identity != key) {
                    identity = key
                    cancelRetry()
                    albumState = if (generation == 0 && key != null) carry else AlbumState.UNKNOWN
                    if (key == null) ++generation else lookup(key)
                }
                publish()
            }
            private fun publish() {
                val buttons = buttons(player)
                if (buttons == last) return
                last = buttons
                session.setMediaButtonPreferences(buttons)
            }
            override fun onMediaMetadataChanged(mediaMetadata: androidx.media3.common.MediaMetadata) = update()
            override fun onAvailableCommandsChanged(availableCommands: Player.Commands) = update()
            override fun onRepeatModeChanged(repeatMode: Int) = update()
            override fun onShuffleModeEnabledChanged(shuffleModeEnabled: Boolean) = update()
        }
        onSave = listener::saveStatus
        detachListener = {
            active = false
            listener.cancelRetry()
            player.removeListener(listener)
        }
        player.addListener(listener)
        listener.update()
    }

    private fun buttons(p: Player): List<CommandButton> = buildList {
        fun dim(action: String, label: String) {
            add(CommandButton.Builder(CommandButton.ICON_UNDEFINED).setCustomIconResId(dimIcons.getValue(action))
                .setDisplayName("$label (unavailable)").setSessionCommand(dimCommands.getValue(action))
                .setSlots(CommandButton.SLOT_OVERFLOW).build())
        }
        fun button(action: String, icon: Int, label: String) {
            if (p.isCommandAvailable(actions.getValue(action))) {
                add(CommandButton.Builder(icon).setDisplayName(label)
                    .setSessionCommand(SessionCommand(action, Bundle.EMPTY))
                    .setSlots(CommandButton.SLOT_OVERFLOW).build())
            } else dim(action, label)
        }
        button(BACK, CommandButton.ICON_SKIP_BACK_10, "Back 10 seconds")
        button(FORWARD, CommandButton.ICON_SKIP_FORWARD_10, "Forward 10 seconds")
        val addSlot = when (albumState) {
            AlbumState.SAVED -> "saved"
            AlbumState.SENDING, AlbumState.WAITING -> "saving"
            else -> "add"
        }
        for (album in albums) {
            if (album.action in listOf("add", "saved", "saving") && album.action != addSlot) continue
            if (!available(p, album)) {
                if (album.action == addSlot) dim("add", "Add album to Roon library") else dim(album.action, album.label)
                continue
            }
            add(CommandButton.Builder(CommandButton.ICON_UNDEFINED).setCustomIconResId(album.icon)
                .setDisplayName(album.label).setSessionCommand(album.command)
                .setSlots(CommandButton.SLOT_OVERFLOW).build())
        }
        if (p.shuffleModeEnabled) button(SHUFFLE, CommandButton.ICON_SHUFFLE_ON, "Turn shuffle off")
        else button(SHUFFLE, CommandButton.ICON_SHUFFLE_OFF, "Turn shuffle on")
        when (p.repeatMode) {
            Player.REPEAT_MODE_ALL -> button(REPEAT, CommandButton.ICON_REPEAT_ALL, "Repeat one")
            Player.REPEAT_MODE_ONE -> button(REPEAT, CommandButton.ICON_REPEAT_ONE, "Turn repeat off")
            else -> button(REPEAT, CommandButton.ICON_REPEAT_OFF, "Repeat all")
        }
    }
}
