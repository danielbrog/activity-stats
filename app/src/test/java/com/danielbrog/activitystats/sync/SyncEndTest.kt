package com.danielbrog.activitystats.sync

import org.junit.Assert.assertEquals
import org.junit.Test

/** How a sync ends: skipped items get another try, but never forever. */
class SyncEndTest {

    private fun end(more: Boolean = false, tryAgain: Boolean = false, incomplete: Boolean = false, attempt: Int = 0) =
        syncEnd(more, tryAgain, incomplete, attempt)

    @Test
    fun aCleanRunIsDone() {
        assertEquals(SyncEnd.Done, end())
        assertEquals(SyncEnd.Done, end(attempt = 8))
    }

    @Test
    fun moreToFetchQueuesTheNextRunWhateverElseHappened() {
        assertEquals(SyncEnd.QueueNext, end(more = true))
        assertEquals(SyncEnd.QueueNext, end(more = true, tryAgain = true, incomplete = true, attempt = 8))
    }

    @Test
    fun aSkippedItemIsRetriedFourTimesThenLeftForTheNextSync() {
        val ends = (0..5).map { end(tryAgain = true, attempt = it) }
        assertEquals(List(4) { SyncEnd.Retry } + List(2) { SyncEnd.Incomplete }, ends)
    }

    @Test
    fun aLimitOrAnUnreadableItemIsNeitherRetriedNorDone() {
        assertEquals(SyncEnd.Incomplete, end(incomplete = true))
    }
}
