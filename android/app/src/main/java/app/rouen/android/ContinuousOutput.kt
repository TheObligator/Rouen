package app.rouen.android

import android.content.Context
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.ForwardingAudioSink
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.IdentityHashMap
import kotlin.math.roundToLong

/** Both renderers run on the same playback looper. Only the selected input
 * writes to the device. A speculative decoder cannot pause, flush or release it. */
@UnstableApi
internal class ContinuousOutput(private val monitor: ((ByteBuffer) -> Unit)? = null) {
    private val thread = HandlerThread("Rouen audio", Process.THREAD_PRIORITY_AUDIO).apply { start() }
    private val handler = Handler(thread.looper)
    private val inputs = IdentityHashMap<ExoPlayer, Input>()
    private var sink: AudioSink? = null
    private var active: Input? = null
    private var pending: ByteBuffer? = null
    private var pendingTime = 0L
    private var storage = ByteBuffer.allocateDirect(0)
    private val lock = Any()
    private data class Block(val data: ByteBuffer, val time: Long, val frames: Int, val config: Config)
    private data class Config(val format: Format, val size: Int, val map: IntArray?) {
        val layout = when (format.pcmEncoding) {
            C.ENCODING_PCM_FLOAT -> 4
            C.ENCODING_PCM_16BIT -> 2
            C.ENCODING_PCM_24BIT -> 3
            C.ENCODING_PCM_32BIT -> 4
            else -> 0
        }.takeIf { it > 0 && format.channelCount in 1..8 && format.sampleRate in 8000..192000 }?.let {
            PcmJoin.Layout(format.sampleRate, format.channelCount, it, format.pcmEncoding == C.ENCODING_PCM_FLOAT)
        }
    }

    fun build(context: Context, setup: ExoPlayer.Builder.() -> Unit = {}): ExoPlayer {
        lateinit var input: Input
        val factory = object : DefaultRenderersFactory(context) {
            override fun buildAudioSink(context: Context, enableFloatOutput: Boolean, enableAudioTrackPlaybackParams: Boolean): AudioSink {
                val shared = sink ?: requireNotNull(super.buildAudioSink(context, enableFloatOutput, enableAudioTrackPlaybackParams)).also { sink = it }
                input = Input(shared)
                synchronized(lock) { if (active == null) active = input }
                return input
            }
        }.setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_PREFER)
            .setEnableAudioFloatOutput(true)
        return ExoPlayer.Builder(context, factory).setPlaybackLooper(thread.looper)
            .experimentalSetDynamicSchedulingEnabled(true)
            .apply(setup).build().also { inputs[it] = input }
    }

    fun release(player: ExoPlayer) {
        inputs.remove(player)
        player.release()
    }

    fun close() {
        inputs.clear()
        thread.quitSafely()
    }

    private fun us(frames: Long, rate: Int) = (frames * 1000000.0 / rate).roundToLong()

    /** Snapshot immutable blocks, then do all correlation outside the lock
     * on the file executor. A seek or new stream invalidates the result. */
    class Match internal constructor(internal val commit: () -> Long?)
    // Queue behind ExoPlayer's play command on the shared playback looper.
    fun afterPlaybackCommands(action: () -> Unit) { handler.post { action() } }

    fun probe(from: ExoPlayer, to: ExoPlayer, requireStarted: Boolean = false): (() -> Match?)? {
        val a = inputs[from] ?: return null
        val b = inputs[to] ?: return null
        synchronized(lock) {
            val layout = a.config?.layout ?: return null
            val rate = layout.rate
            if (active !== a || a === b || b.config?.layout != layout ||
                !a.config?.map.contentEquals(b.config?.map) || b.queue.any { it.config !== b.config } ||
                a.frames < rate / 5 || b.frames < rate / 3 || a.draining || a.queue.isNotEmpty()) return null
            val old = a.history.map { it.data.duplicate() }
            val fresh = b.queue.map { it.data.duplicate() }
            val oldVersion = a.version
            val newVersion = b.version
            val submitted = a.total
            return {
                val tail = layout.mono(old)
                val samples = layout.mono(fresh)
                PcmJoin.cut(tail, samples, rate)?.let { cut ->
                    Match {
                        synchronized(lock) {
                            val trim = cut + a.total - submitted
                            if ((requireStarted && !b.started) || active !== a || a.version != oldVersion || b.version != newVersion ||
                                a.draining || trim !in 0..(b.frames - rate / 8).toLong()) null
                            else {
                                val end = a.history.last()
                                val outTime = end.time + us(end.frames.toLong(), rate)
                                b.drop(trim.toInt(), layout)
                                val inTime = b.queue.first().time
                                val adjustment = inTime - b.offset - (outTime - a.offset)
                                b.shift = a.shift + outTime - inTime
                                select(b, true)
                                adjustment / 1000L
                            }
                        }
                    }
                }
            }
        }
    }

    // A growing source cannot rewind samples already read by the silent renderer.
    // Slide its decoded window instead of flushing up to five seconds on each seek.
    fun discardBefore(player: ExoPlayer, positionMs: Long): Boolean {
        val input = inputs[player] ?: return false
        synchronized(lock) {
            if (input === active || input.config?.layout == null) return false
            input.trimBefore(positionMs * 1000L)
            return true
        }
    }

    internal fun diagnostic(player: ExoPlayer) = synchronized(lock) {
        inputs[player]?.let { "${it.config?.layout} frames=${it.frames} queued=${it.queue.size} end=${it.draining} v=${it.version}" }
    }

    fun activate(player: ExoPlayer) {
        val b = inputs.getValue(player)
        synchronized(lock) { if (active !== b) select(b, false) }
    }

    private fun select(b: Input, joined: Boolean) {
        active?.clear()
        active = b
        b.version++
        b.rebind = true
        if (joined) b.keepConfiguration()
        if (!joined) {
            b.shift = 0
            pending = null
            b.restart = true
        }
        handler.post { synchronized(lock) { if (active === b) b.bind() } }
    }

    // Keep ownership of a partly written buffer even when Media3 releases the old codec.
    private fun drain(): Boolean {
        val block = pending ?: return true
        if (!sink!!.handleBuffer(block, pendingTime, 1)) return false
        monitor?.invoke(block.asReadOnlyBuffer().apply { rewind() })
        pending = null
        return true
    }

    private inner class Input(val device: AudioSink) : ForwardingAudioSink(device) {
        var config: Config? = null
        var shift = 0L
        var offset = 0L
        var version = 0L
        var total = 0L
        var frames = 0
        var started = false
        var draining = false
        private var discardUs = Long.MIN_VALUE
        var restart = false
        private var applied: Config? = null
        var rebind = false
        private var listener: AudioSink.Listener? = null
        private var gain = 1f
        val history = ArrayDeque<Block>()
        val queue = ArrayDeque<Block>()
        private val selected get() = active === this

        fun clear() {
            version++
            history.clear()
            queue.clear()
            total = 0
            discardUs = Long.MIN_VALUE
            frames = 0
            shift = 0
            draining = false
        }

        fun drop(count: Int, layout: PcmJoin.Layout) {
            var left = count
            while (left > 0) {
                val h = queue.removeFirst()
                if (left < h.frames) {
                    val data = h.data.duplicate()
                    data.position(data.position() + left * layout.stride)
                    queue.addFirst(Block(data.slice(), h.time + us(left.toLong(), layout.rate), h.frames - left, h.config))
                }
                left -= h.frames
            }
            frames -= count
        }

        // Timestamps include the renderer offset. Keep a partial packet when
        // the cut falls between its frames, even if it has yet to be decoded.
        fun trimBefore(positionUs: Long) {
            discardUs = positionUs
            while (queue.isNotEmpty()) {
                val block = queue.first()
                val layout = block.config.layout ?: return
                val delta = discardUs - (block.time - offset)
                if (delta <= 0) break
                val count = (delta * layout.rate / 1000000.0).roundToLong().coerceAtMost(block.frames.toLong())
                if (count == 0L) break
                drop(count.toInt(), layout)
                version++
            }
            if (queue.isNotEmpty()) discardUs = Long.MIN_VALUE
        }

        fun keepConfiguration() { applied = config }

        fun bind() {
            if (!rebind) return
            rebind = false
            listener?.let(device::setListener)
            if (restart) {
                restart = false
                device.pause()
                device.flush()
                applied = null
            }
            device.setOutputStreamOffsetUs(offset + shift)
            device.setVolume(gain)
        }

        override fun setListener(value: AudioSink.Listener) = synchronized(lock) {
            listener = value
            if (selected) device.setListener(value)
        }

        override fun configure(format: Format, size: Int, channels: IntArray?) = synchronized(lock) {
            config = Config(format, size, channels)
            if (selected) {
                bind()
                device.configure(format, size, channels)
                applied = config
            }
            version++
            history.clear()
            frames = queue.sumOf { it.frames }
            draining = false
        }

        private fun send(block: Block) {
            val layout = block.config.layout
            if (layout != null) {
                history.addLast(block)
                total += block.frames
                frames += block.frames
                while (history.size > 1 && frames - history.first().frames >= layout.rate / 4) {
                    frames -= history.removeFirst().frames
                }
            }
            val data = block.data.duplicate()
            if (storage.capacity() < data.remaining()) storage = ByteBuffer.allocateDirect(data.remaining()).order(ByteOrder.nativeOrder())
            storage.clear()
            storage.put(data).flip()
            pending = storage
            pendingTime = block.time + shift
        }

        private fun deliver(): Boolean {
            bind()
            if (!drain()) return false
            while (queue.isNotEmpty()) {
                val packet = queue.removeFirst()
                useConfig(packet.config)
                frames -= packet.frames
                send(packet)
                if (!drain()) return false
            }
            return true
        }

        private fun useConfig(value: Config?) {
            if (value == null || applied === value) return
            device.configure(value.format, value.size, value.map)
            applied = value
        }

        override fun handleBuffer(data: ByteBuffer, time: Long, count: Int): Boolean = synchronized(lock) {
            if (selected && !deliver()) return false
            if (!data.hasRemaining()) return true
            if (selected) useConfig(config)
            val layout = config?.layout
            if (layout == null || data.remaining() % layout.stride != 0) {
                return selected && device.handleBuffer(data, time + shift, count)
            }
            if (!selected && frames >= minOf(layout.rate * 5, 4194304 / layout.stride)) return false
            val bytes = ByteArray(data.remaining())
            data.get(bytes)
            val block = Block(ByteBuffer.wrap(bytes), time, bytes.size / layout.stride, checkNotNull(config))
            if (discardUs != Long.MIN_VALUE) {
                queue.addLast(block)
                frames += block.frames
                trimBefore(discardUs)
                if (selected) deliver()
                return true
            }
            if (selected) {
                send(block)
                drain()
            } else {
                queue.addLast(block)
                frames += block.frames
            }
            true
        }

        // We can accept a packet before AudioTrack finishes writing it. Its
        // capacity is an unsafe scheduling hint here. Use Media3's regular
        // refill interval while playing and keep standby preparation dynamic.
        override fun getAudioTrackBufferSizeUs(): Long = C.TIME_UNSET
        override fun getCurrentPositionUs(ended: Boolean): Long = synchronized(lock) {
            if (!selected || restart) return AudioSink.CURRENT_POSITION_NOT_SET
            val t = device.getCurrentPositionUs(ended)
            if (t == AudioSink.CURRENT_POSITION_NOT_SET) t else t - shift
        }
        override fun hasPendingData() = synchronized(lock) {
            queue.isNotEmpty() || selected && (pending != null || device.hasPendingData())
        }
        override fun isEnded() = synchronized(lock) {
            queue.isEmpty() && (!selected || pending == null && device.isEnded)
        }
        override fun playToEndOfStream() = synchronized(lock) {
            if (selected && deliver()) {
                draining = true
                device.playToEndOfStream()
            }
        }
        override fun play() = synchronized(lock) {
            started = true
            if (selected) { bind(); device.play() }
        }
        override fun pause() = synchronized(lock) { started = false; if (selected) device.pause() }
        override fun flush() = synchronized(lock) {
            clear()
            if (selected) { pending = null; device.flush() }
        }
        override fun reset() = synchronized(lock) {
            started = false
            clear()
            if (selected) { pending = null; device.reset() }
        }
        override fun release() = synchronized(lock) { if (selected) device.release() }
        override fun handleDiscontinuity() = synchronized(lock) {
            version++
            if (selected) device.handleDiscontinuity()
        }
        override fun setOutputStreamOffsetUs(value: Long) = synchronized(lock) {
            offset = value
            if (selected) device.setOutputStreamOffsetUs(value + shift)
        }
        override fun setVolume(value: Float) = synchronized(lock) {
            gain = value
            if (selected) device.setVolume(value)
        }
        override fun setAudioSessionId(value: Int) = synchronized(lock) { if (selected) device.setAudioSessionId(value) }
        override fun setAudioAttributes(value: AudioAttributes) = synchronized(lock) { if (selected) device.setAudioAttributes(value) }
        override fun setPlaybackParameters(value: PlaybackParameters) = synchronized(lock) { if (selected) device.setPlaybackParameters(value) }
    }
}
