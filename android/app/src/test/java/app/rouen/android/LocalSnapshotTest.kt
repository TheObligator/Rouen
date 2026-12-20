package app.rouen.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class LocalSnapshotTest {
    @Test fun readersSeeCompleteImmutableRevisions() {
        val view = LocalSnapshot()
        val state = JSONObject().put("state", "playing")
        view.publish(true, state, false) { "[1,2]" }
        val first = view.read()
        view.publish(true, state.put("position", 42), false) { error("unnecessary rebuild") }
        assertEquals("[1,2]", view.read().queue)
        assertFalse(JSONObject(first.state).has("position"))
        assertEquals(2L, view.read().version)
        view.publish(false, JSONObject().put("state", "stopped"), false) { error("not playing") }
        assertEquals("[]", view.read().queue)
    }
}
