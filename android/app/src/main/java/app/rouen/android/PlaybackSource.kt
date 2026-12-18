package app.rouen.android

import android.content.Context
import android.os.ParcelFileDescriptor
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.*
import java.io.IOException

/** Keep the open file, not an Android provider dependency on the package being updated. */
@UnstableApi
internal class PlaybackSource(private val context: Context, private val normal: DataSource) : DataSource {
    private var descriptor: ParcelFileDescriptor? = null
    private var source = normal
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
        return source.open(spec)
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int) = source.read(buffer, offset, length)
    override fun getUri() = source.uri
    override fun getResponseHeaders() = source.responseHeaders
    override fun close() {
        try { source.close() } finally {
            source = normal
            descriptor?.close()
            descriptor = null
        }
    }
}
