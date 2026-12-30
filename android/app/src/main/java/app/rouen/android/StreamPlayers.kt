package app.rouen.android

import android.content.Context
import android.util.Log
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.ResolvingDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import java.net.MalformedURLException
import java.net.URL

/** The ExoPlayers that play Rouen's streams, and how they read them. Moved out of [PlayerService] unchanged (2.1.1-t85). */
@UnstableApi
internal class StreamPlayers(
    private val context: Context, private val buffer: ResumeBuffer, private val guard: StreamGuard,
    private val output: () -> ContinuousOutput, private val base: () -> String, private val api: () -> Api?,
    private val atHome: () -> Boolean, private val paused: () -> Boolean, private val starving: () -> Boolean
) {
    fun sources(): DefaultMediaSourceFactory {
        val userAgent = "RouenAndroid/" + BuildConfig.VERSION_NAME
        val factory = DefaultHttpDataSource.Factory()
            .setConnectTimeoutMs(CONNECT_TIMEOUT_MS)
            .setReadTimeoutMs(READ_TIMEOUT_MS)
            .setUserAgent(userAgent)
        // Rouen's sessions over HTTP use ResilientStreamDataSource for byte-exact recovery below
        // Media3's extractor; downloaded albums use file:// or content:// offline (§4.19).
        val normal = DefaultDataSource.Factory(context, factory)
        val audio = ResolvingDataSource.Factory({
            PlaybackSource(context, normal.createDataSource(), buffer) {
                ResilientStreamDataSource(
                    resolveSpec = { spec -> PlaybackSource.rebase(spec, base(), api()) },
                    opener = { spec -> HttpStreamConnection.open(spec, userAgent, CONNECT_TIMEOUT_MS, READ_TIMEOUT_MS) },
                    guard = guard,
                    isPaused = paused,
                    isStarving = starving,
                    original = buffer::original
                )
            }
        }) { spec -> PlaybackSource.rebase(spec, base(), api()) }
        return DefaultMediaSourceFactory(audio).setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(LOAD_RETRIES))
    }

    fun setStream(p: ExoPlayer, item: MediaItem, position: Long) {
        p.setMediaSource(StartupSource(sources().createMediaSource(item)), position)
    }

    fun build(): ExoPlayer {
        val ahead = PlaybackBuffer { atHome() }.loadControl()
        return output().build(context) {
            setSeekBackIncrementMs(TrackControls.JUMP_MS)
            setSeekForwardIncrementMs(TrackControls.JUMP_MS)
            setLoadControl(ahead)
            setMediaSourceFactory(sources())
            setAudioAttributes(
                AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(),
                /* handled by PlaybackFocus */ false
            )
            setHandleAudioBecomingNoisy(true)
            setWakeMode(C.WAKE_MODE_NETWORK)
        }.also {
            // Only the next explicit Media3 item can be prepared. No speculative Roon transport.
            it.setPreloadConfiguration(ExoPlayer.PreloadConfiguration(5_000_000L))
        }
    }

    companion object {
        /** A session's url, relative to the server as Rouen gives it, made absolute. */
        fun resolve(base: String, url: String): String? {
            if (url.isEmpty()) return null
            return try {
                URL(URL("$base/"), url).toString()
            } catch (e: MalformedURLException) {
                Log.w("RouenPlayer", "bad session url: $url")
                null
            }
        }

        // Keep HTTP reads bounded so half-open cellular/Tailscale sockets recover via byte Range
        // instead of hanging silently for minutes; paused sessions rest quietly between checks.
        private const val READ_TIMEOUT_MS = 25_000
        private const val CONNECT_TIMEOUT_MS = 10_000
        private const val LOAD_RETRIES = 40
    }
}
