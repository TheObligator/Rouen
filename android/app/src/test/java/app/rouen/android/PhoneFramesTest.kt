package app.rouen.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class PhoneFramesTest {
    @Test fun ordersCommandsRejectsOldSamplesAndResumesTheWatch() {
        val feed = PhoneFrames()
        val now = JSONObject().put("queue_item_id", "first").put("seek", 120)
        val frame = JSONObject().put("ack", 2).put("now", now)
        assertNull(feed.metadata(frame, 1, 2, 0))
        assertNull(feed.metadata(frame, 2, 3, 0))
        assertFalse(feed.active(1))
        assertSame(now, feed.metadata(frame, 2, 2, 2))
        now.put("seek", 121)
        assertNull(feed.metadata(frame, 2, 2, 1002))
        assertTrue(feed.active(3000))
        assertFalse(feed.active(3502))
        now.put("queue_item_id", "second")
        assertSame(now, feed.metadata(frame, 2, 2, 4002))
        feed.reset()
        assertFalse(feed.active(4003))
        assertSame(now, feed.metadata(frame, 2, 2, 4004))
        assertNull(feed.metadata(JSONObject(), 2, 2, 8000))
        assertFalse(feed.active(8001))
    }
}
