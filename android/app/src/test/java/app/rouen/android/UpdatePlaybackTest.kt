package app.rouen.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdatePlaybackTest {
    @Test fun olderPlayersAreOfferedTheCarResumeAndTrackChangeFixes() {
        assertTrue(PlaybackSetup.needsResumeUpdate(201001128L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001131L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001132L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001133L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001134L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001135L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001136L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001137L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001138L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001139L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001140L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001141L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001142L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001143L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001144L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001145L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001146L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001147L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001148L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001149L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001150L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001151L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001152L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001153L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001154L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001155L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001156L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001157L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001158L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001160L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001161L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001162L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001163L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001165L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001166L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001168L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001169L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001171L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001172L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001173L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001174L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001175L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001176L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001177L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001178L))
        assertTrue(PlaybackSetup.needsResumeUpdate(201001179L))
        assertTrue("forgets a trip when Android closes it", PlaybackSetup.needsResumeUpdate(201001185L))
        assertTrue("isn't woken at home", PlaybackSetup.needsResumeUpdate(201001190L))
        assertFalse(PlaybackSetup.needsResumeUpdate(201001191L))
        if (BuildConfig.VERSION_CODE >= 201001191) {
            assertFalse(PlaybackSetup.needsResumeUpdate(BuildConfig.VERSION_CODE.toLong()))
        }
    }

    @Test fun lostCompanionPinOnlyRecognizesKnownPublishedCopies() {
        assertTrue(PlaybackSetup.publishedPlayer("myO8l9vXgTOKp7v5O9nzerZU91Ot28/8G2A8jlmeIeU="))
        assertFalse(PlaybackSetup.publishedPlayer("myO8l9vXgTOKp7v5O9nzerZU91Ot28/8G2A8jlmeIeA="))
        assertFalse(PlaybackSetup.publishedPlayer(""))
    }

    @Test fun silentGapsAndLostCompanionContactDoNotCountAsIdle() {
        for (state in listOf(null, "starting", "buffering", "playing", "handoff", "car", "grace"))
            assertFalse(PlaybackInstaller.idle(false, state, true))
        assertFalse(PlaybackInstaller.idle(true, "idle", true))
        assertTrue(PlaybackInstaller.idle(false, "idle", true))
        assertTrue(PlaybackInstaller.idle(false, null, false))
    }

    @Test fun automaticUpdateRequiresAnOlderInstalledCompanionAndAndroidApproval() {
        fun auto(sdk: Int = 31, installed: Long? = 44, allowed: Boolean = true,
                 owner: Boolean = true, approval: Boolean = false) =
            PlaybackInstaller.eligible(sdk, installed, 45, allowed, owner, approval)
        assertTrue(auto())
        assertTrue(auto(sdk = 35))
        assertFalse(auto(sdk = 30))
        assertFalse(auto(installed = null))
        assertFalse(auto(installed = 45))
        assertFalse(auto(installed = 46))
        assertFalse(auto(allowed = false))
        assertFalse(auto(owner = false))
        assertFalse(auto(approval = true))
    }

    @Test fun onlyExplicitManualSessionsMayLaunchAndroidConfirmation() {
        assertTrue(PlaybackInstaller.manualConfirmation(false, false))
        assertFalse(PlaybackInstaller.manualConfirmation(true, true))
        assertFalse(PlaybackInstaller.manualConfirmation(true, false))
        assertFalse(PlaybackInstaller.manualConfirmation(false, true))
    }

    @Test fun onlySuccessfulUnattendedUpdatesOfThisVersionCanBeReportedAsAutomatic() {
        val current = BuildConfig.VERSION_CODE.toLong()
        assertTrue(PlaybackInstaller.automaticInstall(true, current))
        assertFalse(PlaybackInstaller.automaticInstall(false, current))
        assertFalse(PlaybackInstaller.automaticInstall(true, current - 1))
    }

    @Test fun companionStatusPayloadReportsInstalledAndAvailability() {
        val j = org.json.JSONObject(PlaybackSetup.statusPayload(true, "2.1.1-t19", true, "2.1.1-t45", true))
        assertTrue(j.getBoolean("installed"))
        assertTrue(j.getBoolean("available"))
        org.junit.Assert.assertEquals("2.1.1-t19", j.getString("version"))
        org.junit.Assert.assertEquals("2.1.1-t45", j.getString("bundled"))
    }

    @Test fun restartRequiresRecentPlaybackOnThisServer() {
        assertTrue(UpdatePlayback.fresh(3000, 3010, true))
        assertFalse(UpdatePlayback.fresh(3000, 3010, false))
        assertFalse(UpdatePlayback.fresh(30001, 3010, true))
        assertFalse(UpdatePlayback.fresh(3000, 30001, true))
        assertFalse(UpdatePlayback.fresh(-1, 3010, true))
        assertFalse(UpdatePlayback.fresh(3000, -1, true))
    }
}

class UpdateQueueTest {
    @Test fun mixedQueueKeepsOrderAndRepeatedTracks() {
        val t = DownloadStore.Track(1, "One", 1, 1, 180, 0L, "flac", "one.flac", true)
        val a = DownloadStore.Album("a", "Album", "Artist", "", "original", "done",
            listOf(t), "", 0L, java.io.File("/music/a"))
        val b = a.copy(key = "b", stream = "/api/phone/album/file?title=Album")
        val order = listOf("local-b-1", "local-a-1", "local-b-1")
        val saved = UpdateQueue.decode(UpdateQueue.encode(order, mapOf("a" to a, "b" to b)))
        org.junit.Assert.assertEquals(order, saved.order)
        org.junit.Assert.assertEquals(b.stream, saved.albums["b"]?.stream)
        org.junit.Assert.assertNull(saved.albums["a"]?.stream)
        org.junit.Assert.assertEquals(t.file, saved.albums["a"]?.tracks?.single()?.file)
    }
}
