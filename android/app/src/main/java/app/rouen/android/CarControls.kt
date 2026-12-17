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
open class CarControls : MediaLibrarySession.Callback {
    override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
        val commands = MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon()
        for (action in actions.keys) commands.add(SessionCommand(action, Bundle.EMPTY))
        return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
            .setAvailableSessionCommands(commands.build()).build()
    }

    override fun onCustomCommand(
        session: MediaSession, controller: MediaSession.ControllerInfo, customCommand: SessionCommand, args: Bundle
    ): ListenableFuture<SessionResult> {
        val p = session.player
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

        fun attach(session: MediaSession) {
            val player = session.player
            val listener = object : Player.Listener {
                private var last: List<CommandButton>? = null
                fun update() {
                    val buttons = buttons(player)
                    if (buttons == last) return
                    last = buttons
                    session.setMediaButtonPreferences(buttons)
                }
                override fun onAvailableCommandsChanged(availableCommands: Player.Commands) = update()
                override fun onRepeatModeChanged(repeatMode: Int) = update()
                override fun onShuffleModeEnabledChanged(shuffleModeEnabled: Boolean) = update()
            }
            player.addListener(listener)
            listener.update()
        }

        private fun buttons(p: Player): List<CommandButton> = buildList {
            fun button(action: String, icon: Int, label: String) {
                if (p.isCommandAvailable(actions.getValue(action))) {
                    add(CommandButton.Builder(icon).setDisplayName(label)
                        .setSessionCommand(SessionCommand(action, Bundle.EMPTY))
                        .setSlots(CommandButton.SLOT_OVERFLOW).build())
                }
            }
            button(BACK, CommandButton.ICON_SKIP_BACK_10, "Back 10 seconds")
            button(FORWARD, CommandButton.ICON_SKIP_FORWARD_10, "Forward 10 seconds")
            if (p.shuffleModeEnabled) button(SHUFFLE, CommandButton.ICON_SHUFFLE_ON, "Turn shuffle off")
            else button(SHUFFLE, CommandButton.ICON_SHUFFLE_OFF, "Turn shuffle on")
            when (p.repeatMode) {
                Player.REPEAT_MODE_ALL -> button(REPEAT, CommandButton.ICON_REPEAT_ALL, "Repeat one")
                Player.REPEAT_MODE_ONE -> button(REPEAT, CommandButton.ICON_REPEAT_ONE, "Turn repeat off")
                else -> button(REPEAT, CommandButton.ICON_REPEAT_OFF, "Repeat all")
            }
        }
    }
}
