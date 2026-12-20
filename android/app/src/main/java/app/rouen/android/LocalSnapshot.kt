package app.rouen.android

import org.json.JSONObject

/** One main-thread publisher. Bridge readers need neither a Looper nor a
 * mutable view of Media3. The queue is serialized only on structural changes. */
internal class LocalSnapshot {
    data class View(val version: Long, val state: String, val queue: String, val active: Boolean)
    @Volatile private var current = View(0, """{"state":"stopped","version":0}""", "[]", false)
    val active get() = current.active
    fun read() = current
    fun publish(on: Boolean, state: JSONObject, changed: Boolean, queue: () -> String) {
        val old = current
        val version = old.version + 1
        val items = when {
            !on -> "[]"
            !old.active || changed -> queue()
            else -> old.queue
        }
        current = View(version, state.put("version", version).toString(), items, on)
    }
}
