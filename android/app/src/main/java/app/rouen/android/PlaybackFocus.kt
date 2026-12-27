package app.rouen.android

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import androidx.media3.common.Player

/** A decoder swap never changes focus. Request callbacks even for brief notification sounds.
 * A transient interruption can resume only the same, still authorized player. */
internal class PlaybackFocus(context: Context, private val main: Handler,
                             private val current: () -> Player?, private val lost: () -> Unit) {
    private val audio = context.getSystemService(AudioManager::class.java)
    private val interruption = FocusInterruption<Player>()
    private var held: AudioFocusRequest? = null

    fun interrupted(p: Player) = interruption.matches(p, p.currentMediaItemIndex)

    fun abandon() {
        interruption.clear()
        val prior = held ?: return
        held = null
        audio.abandonAudioFocusRequest(prior)
    }

    fun update(p: Player) {
        if (p !== current()) return
        if (p.playbackState == Player.STATE_ENDED || p.playbackState == Player.STATE_IDLE) {
            abandon()
            return
        }
        if (!p.playWhenReady) {
            if (!interruption.matches(p, p.currentMediaItemIndex)) abandon()
            return
        }
        interruption.clear()
        if (held != null) return
        lateinit var request: AudioFocusRequest
        request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
            .setWillPauseWhenDucked(true)
            .setAcceptsDelayedFocusGain(true)
            .setOnAudioFocusChangeListener({ change ->
                val player = current()
                if (held === request && player != null) {
                    ResumeTrace.record("Audio focus change=$change")
                    when (change) {
                        AudioManager.AUDIOFOCUS_LOSS -> { abandon(); lost() }
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> interrupt(player)
                        AudioManager.AUDIOFOCUS_GAIN -> if (interruption.consume(player, player.currentMediaItemIndex)) {
                            if (player.playbackState == Player.STATE_READY || player.playbackState == Player.STATE_BUFFERING)
                                player.play()
                            else abandon()
                        }
                    }
                }
            }, main).build()
        when (audio.requestAudioFocus(request)) {
            AudioManager.AUDIOFOCUS_REQUEST_GRANTED -> held = request
            AudioManager.AUDIOFOCUS_REQUEST_DELAYED -> {
                held = request
                interrupt(p)
            }
            else -> {
                ResumeTrace.record("Audio focus denied")
                lost()
            }
        }
    }

    private fun interrupt(player: Player) {
        if (interruption.begin(player, player.currentMediaItemIndex, player.playWhenReady)) player.pause()
    }

    fun cancelInterruption() {
        if (interruption.pending) abandon()
    }
}

/** Record intent before pause() dispatches callbacks. Repeated losses must preserve it. */
internal class FocusInterruption<T : Any> {
    private var owner: T? = null
    private var index = -1
    val pending get() = owner != null

    fun begin(player: T, item: Int, playing: Boolean): Boolean {
        if (!playing) return false
        owner = player
        index = item
        return true
    }

    fun matches(player: T, item: Int) = owner === player && index == item

    fun consume(player: T, item: Int): Boolean {
        val resume = matches(player, item)
        clear()
        return resume
    }

    fun clear() { owner = null }
}
