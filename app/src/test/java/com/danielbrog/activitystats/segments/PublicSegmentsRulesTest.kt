package com.danielbrog.activitystats.segments

import com.danielbrog.activitystats.data.SegmentEntity
import com.danielbrog.activitystats.data.SegmentStatus
import com.danielbrog.activitystats.data.SyncState
import com.danielbrog.activitystats.segments.ui.SegmentReviewAction
import com.danielbrog.activitystats.segments.ui.SegmentSection
import com.danielbrog.activitystats.segments.ui.activeSegmentsOf
import com.danielbrog.activitystats.segments.ui.buttonLabelOf
import com.danielbrog.activitystats.segments.ui.reviewMessage
import com.danielbrog.activitystats.segments.ui.reviewPlanOf
import com.danielbrog.activitystats.segments.ui.sectionsOf
import com.danielbrog.activitystats.segments.ui.segmentReviewActionOf
import com.danielbrog.activitystats.segments.ui.statusTextOf
import com.danielbrog.activitystats.sync.CloudReview
import com.danielbrog.activitystats.sync.ReviewResult
import com.danielbrog.activitystats.sync.ReviewTally
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Which segments the Public segments screen lists and offers, what its button does, and what it says afterwards. */
class PublicSegmentsRulesTest {

    private fun segment(
        id: String = "s",
        userId: String? = "me",
        status: SegmentStatus = SegmentStatus.PRIVATE,
        syncState: SyncState = SyncState.SYNCED,
        deletedAt: Long? = null,
    ) = SegmentEntity(
        id = id,
        userId = userId,
        name = "Hill",
        path = "",
        distanceMeters = 100.0,
        createdAt = 0,
        updatedAt = 0,
        deletedAt = deletedAt,
        syncState = syncState,
        status = status,
    )

    @Test
    fun aBackedUpSegmentThatIsntWaitingOrPublicCanBeSubmitted() {
        for (status in listOf(SegmentStatus.PRIVATE, SegmentStatus.REJECTED, SegmentStatus.UNPUBLISHED)) {
            assertEquals("$status", SegmentReviewAction.Submit, segmentReviewActionOf(segment(status = status)))
        }
    }

    @Test
    fun aSegmentWaitingToSyncCanBeSubmittedButOneNotGoingToTheServerCant() {
        // A rename waiting to go up: the server already has the segment.
        assertEquals(SegmentReviewAction.Submit, segmentReviewActionOf(segment(syncState = SyncState.PENDING)))
        for (state in listOf(SyncState.LOCAL_ONLY, SyncState.FAILED)) {
            // Nothing to do with it, and its row says why.
            assertEquals("$state", SegmentReviewAction.None, segmentReviewActionOf(segment(syncState = state)))
            assertEquals("$state", "Not backed up yet", statusTextOf(segment(syncState = state)))
        }
    }

    @Test
    fun aWaitingSegmentCanBeWithdrawnAndAPublicOneHasNothing() {
        assertEquals(SegmentReviewAction.Withdraw, segmentReviewActionOf(segment(status = SegmentStatus.SUBMITTED)))
        // Even before it is backed up again after a rename: withdraw only needs the review.
        assertEquals(
            SegmentReviewAction.Withdraw,
            segmentReviewActionOf(segment(status = SegmentStatus.SUBMITTED, syncState = SyncState.PENDING)),
        )
        assertEquals(SegmentReviewAction.None, segmentReviewActionOf(segment(status = SegmentStatus.PUBLIC)))
    }

    @Test
    fun eachRowSaysItsStatus() {
        assertEquals("Private", statusTextOf(segment()))
        assertEquals("Waiting for review", statusTextOf(segment(status = SegmentStatus.SUBMITTED)))
        assertEquals("Not approved", statusTextOf(segment(status = SegmentStatus.REJECTED)))
        assertEquals("Taken down", statusTextOf(segment(status = SegmentStatus.UNPUBLISHED)))
        assertEquals("Public", statusTextOf(segment(status = SegmentStatus.PUBLIC)))
        // A waiting or public one is on the server already, whatever its sync state.
        assertEquals(
            "Waiting for review",
            statusTextOf(segment(status = SegmentStatus.SUBMITTED, syncState = SyncState.FAILED)),
        )
    }

    @Test
    fun onlyYourOwnSegmentsNotDeletedAreListed() {
        val all = listOf(
            segment(id = "mine"),
            segment(id = "deleted", deletedAt = 1),
            segment(id = "someone else's", userId = "other"),
            segment(id = "made signed out", userId = null),
        )
        assertEquals(listOf("mine"), activeSegmentsOf(all, "me").map { it.id })
    }

    @Test
    fun segmentsAreListedByStatusInOrderLeavingOutEmptyLists() {
        val all = listOf(
            segment(id = "public", status = SegmentStatus.PUBLIC),
            segment(id = "rejected", status = SegmentStatus.REJECTED),
            segment(id = "private"),
            segment(id = "taken down", status = SegmentStatus.UNPUBLISHED),
            segment(id = "local", syncState = SyncState.LOCAL_ONLY),
        )
        val sections = sectionsOf(all).map { (section, list) -> section to list.map { it.id } }
        assertEquals(
            listOf(
                SegmentSection.ToSubmit to listOf("private", "local"),
                SegmentSection.NotApproved to listOf("rejected", "taken down"),
                SegmentSection.Approved to listOf("public"),
            ),
            sections,
        )
    }

    @Test
    fun theButtonSubmitsTickedNewOnesAndWithdrawsTickedWaitingOnes() {
        val all = listOf(
            segment(id = "new"),
            segment(id = "waiting", status = SegmentStatus.SUBMITTED),
            segment(id = "public", status = SegmentStatus.PUBLIC),
            segment(id = "local", syncState = SyncState.LOCAL_ONLY),
            segment(id = "unticked"),
        )
        val plan = reviewPlanOf(all, setOf("new", "waiting", "public", "local", "gone"))
        assertEquals(listOf("new"), plan.submit)
        assertEquals(listOf("waiting"), plan.withdraw)
        assertEquals("Submit 1  ·  Withdraw 1", buttonLabelOf(plan))
        assertTrue(reviewPlanOf(all, emptySet()).isEmpty)
        assertEquals("Withdraw 1", buttonLabelOf(reviewPlanOf(all, setOf("waiting"))))
    }

    @Test
    fun theMessageCountsEachOutcomeOfBoth() {
        val submitted = ReviewTally()
            .add(ReviewResult.Done(CloudReview(segmentId = "a", status = "SUBMITTED", syncedAt = 1)))
            .add(ReviewResult.Done(CloudReview(segmentId = "b", status = "SUBMITTED", syncedAt = 1)))
            .add(ReviewResult.NotFound)
            .add(ReviewResult.NotAllowed(null))
        val withdrawn = ReviewTally()
            .add(ReviewResult.Done(CloudReview(segmentId = "c", status = "PRIVATE", syncedAt = 1)))
            .add(ReviewResult.NotAllowed(null))
        assertEquals(
            "Submitted 2 segments for review. 1 segment not on the server yet: try again once backed up. " +
                "1 segment already public. Withdrew 1 segment: private again. 1 segment no longer waiting for review.",
            reviewMessage(submitted, withdrawn),
        )
        assertEquals("Nothing was sent.", reviewMessage(ReviewTally(), ReviewTally()))
    }

    @Test
    fun limitsFailuresSignInAndConnectionTroubleAreMentioned() {
        val none = ReviewTally()
        assertEquals(
            "Today's submit limit is reached; the rest can go tomorrow.",
            reviewMessage(none.add(ReviewResult.LimitReached(5)), none),
        )
        assertEquals(
            "Today's edit limit is reached; withdraw the rest tomorrow.",
            reviewMessage(none, none.add(ReviewResult.LimitReached(5))),
        )
        assertEquals("1 segment couldn't be submitted. Try again.", reviewMessage(none.addFailure(), none))
        assertEquals("1 segment couldn't be withdrawn. Try again.", reviewMessage(none, none.addFailure()))
        // Said once, whichever half ran into it.
        assertEquals(
            "Couldn't confirm your sign-in. Try again.",
            reviewMessage(none.withSignInRejected(), none.withSignInRejected()),
        )
        assertEquals("Couldn't reach the server. Try again.", reviewMessage(none, none.withUnreachable()))
    }

    @Test
    fun aLimitSignInOrConnectionTroubleStopsABatch() {
        assertTrue(ReviewTally().add(ReviewResult.LimitReached(5)).stopped)
        assertFalse(ReviewTally().add(ReviewResult.NotFound).stopped)
        assertTrue(ReviewTally().withSignInRejected().stopped)
        assertTrue(ReviewTally().withUnreachable().stopped)
    }
}
