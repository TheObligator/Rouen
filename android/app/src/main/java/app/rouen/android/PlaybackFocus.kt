package app.rouen.android

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import androidx.media3.common.Player

/** A decoder swap never changes focus. Let Android duck music for navigation.
 * A transient interruption can resume only the same, still authorized player. */
internal class PlaybackFocus(context: Context, private val main: Handler,
                             private val current: () -> Player?, private val lost: () -> Unit) {
    private val audio = context.getSystemService(AudioManager::class.java)
    private var interrupted: Player? = null
    private var held: AudioFocusRequest? = null

    fun abandon() {
        interrupted = null
        val prior = held ?: return
        held = null
        audio.abandonAudioFocusRequest(prior)
    }

    fun update(p: Player) {
        if (p !== current()) return
        if (!p.playWhenReady || p.playbackState == Player.STATE_ENDED || p.playbackState == Player.STATE_IDLE) {
            if (interrupted !== p) abandon()
            return
        }
        interrupted = null
        if (held != null) return
        lateinit var request: AudioFocusRequest
        request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
            .setOnAudioFocusChangeListener({ change ->
                val player = current()
                if (held === request && player != null) {
                    ResumeTrace.record("Audio focus change=$change")
                    when (change) {
                        AudioManager.AUDIOFOCUS_LOSS -> { abandon(); lost() }
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> if (player.playWhenReady) {
                            interrupted = player
                            player.pause()
                        }
                        AudioManager.AUDIOFOCUS_GAIN -> if (interrupted === player) {
                            interrupted = null
                            player.play()
                        }
                    }
                }
            }, main).build()
        if (audio.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) held = request
        else {
            ResumeTrace.record("Audio focus denied")
            lost()
        }
    }

    fun cancelInterruption() {
        if (interrupted != null) abandon()
    }
}
