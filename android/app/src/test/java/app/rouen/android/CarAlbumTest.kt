package app.rouen.android

import app.rouen.android.CarControls.AlbumState
import org.junit.Assert.assertEquals
import org.junit.Test

class CarAlbumTest {
    @Test fun aRadioOfferNeverOverridesConfirmedOrPendingLibraryMembership() {
        for (service in listOf(null, "tidal", "qobuz")) {
            assertEquals(AlbumState.SAVED, AlbumState.fromLibrary("in-library", service))
            assertEquals(AlbumState.WAITING, AlbumState.fromLibrary("waiting", service))
            assertEquals(AlbumState.UNKNOWN, AlbumState.fromLibrary(null, service))
        }
    }

    @Test fun onlyUnsavedOffersCanBeAddedOrRetried() {
        for (status in listOf("none", "not-taken")) {
            assertEquals(AlbumState.UNAVAILABLE, AlbumState.fromLibrary(status))
            assertEquals(AlbumState.UNAVAILABLE, AlbumState.fromLibrary(status, "other"))
            assertEquals(AlbumState.AVAILABLE, AlbumState.fromLibrary(status, "tidal"))
            assertEquals(AlbumState.AVAILABLE, AlbumState.fromLibrary(status, "qobuz"))
        }
    }
}
