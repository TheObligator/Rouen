package app.rouen.android

import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.*
import java.io.IOException

/** Keep the open file, not an Android provider dependency on the package being updated. */
@UnstableApi
internal class PlaybackSource(
    private val context: Context,
    private val normal: DataSource,
    private val buffer: ResumeBuffer,
    private val liveStream: (() -> DataSource)? = null
) : DataSource {
    private var descriptor: ParcelFileDescriptor? = null
    private var source = normal
    private var streaming = false
    private var streamSession = ""
    private val listeners = mutableListOf<TransferListener>()

    override fun addTransferListener(listener: TransferListener) {
        listeners.add(listener)
        normal.addTransferListener(listener)
    }

    override fun open(spec: DataSpec): Long {
        val uri = spec.uri
        if (uri.scheme == "content" && uri.authority == PlaybackBridge.LIBRARY) {
            val file = try {
                context.contentResolver.acquireUnstableContentProviderClient(uri)?.use { it.openFile(uri, "r") }
            } catch (e: android.os.RemoteException) {
                throw IOException("Rouen is updating", e)
            } ?: throw IOException("Downloaded track unavailable")
            descriptor = file
            source = FileDescriptorDataSource(file.fileDescriptor, 0L, file.statSize)
            listeners.forEach(source::addTransferListener)
        }
        streaming = uri.path == "/api/phone/audio" && uri.scheme in listOf("http", "https")
        streamSession = if (streaming) uri.getQueryParameter("session").orEmpty() else ""
        if (streaming && liveStream != null) {
            source = liveStream.invoke()
            listeners.forEach(source::addTransferListener)
        }
        val length = source.open(spec)
        if (streaming) buffer.open(streamSession, spec.position)
        return length
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int) = source.read(buffer, offset, length).also {
        if (streaming && it > 0) this.buffer.read(streamSession, buffer, offset, it)
    }
    override fun getUri() = source.uri
    override fun getResponseHeaders() = source.responseHeaders
    override fun close() {
        try { source.close() } finally {
            source = normal
            descriptor?.close()
            descriptor = null
        }
    }
    companion object {
        /**
         * Each load of a session's audio, as it opens: on the address in use now (a session opened at
         * home and loaded again away goes to the away address), with the login for that address.
         */
        fun rebase(spec: DataSpec, base: String, api: Api?): DataSpec {
            val uri = spec.uri
            if (uri.encodedPath?.startsWith("/api/phone/") != true) return spec
            val to = Uri.parse(base)
            val moved = if (to.encodedAuthority.isNullOrEmpty() || uri.encodedAuthority == to.encodedAuthority) uri
                else uri.buildUpon().scheme(to.scheme).encodedAuthority(to.encodedAuthority).build()
            val cookie = api?.cookie()
            val out = spec.withUri(moved)
            return if (cookie != null) out.withAdditionalHeaders(mapOf("Cookie" to cookie)) else out
        }

    }
}
