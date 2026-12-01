package com.danielbrog.activitystats.sync

import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** Replies to submit and withdraw, as the backend's review-segment route sends them. */
class ReviewResultTest {

    private val submitted = """{"kind":"review","segmentId":"s1","status":"SUBMITTED","submittedAt":5,"syncedAt":5}"""

    @Test
    fun aDoneReplyCarriesTheReview() {
        val result = reviewResultOf(200, submitted)
        assertEquals(
            ReviewResult.Done(CloudReview(segmentId = "s1", status = "SUBMITTED", submittedAt = 5, syncedAt = 5)),
            result,
        )
    }

    @Test
    fun aDoneReplyWithoutAReviewIsARefusal() {
        assertEquals(ReviewResult.Rejected(200), reviewResultOf(200, """{"ok":true}"""))
        assertEquals(ReviewResult.Rejected(200), reviewResultOf(200, """{"kind":"segment","id":"s1"}"""))
        assertEquals(ReviewResult.Rejected(200), reviewResultOf(200, "not json"))
    }

    @Test
    fun aMissingOrDeletedSegmentIsNotFound() {
        assertEquals(ReviewResult.NotFound, reviewResultOf(404, """{"error":"Segment not found"}"""))
    }

    @Test
    fun aRefusedStatusCarriesTheServersReviewOrNull() {
        val publicReview = """{"error":"x","current":""" +
            """{"kind":"review","segmentId":"s1","status":"PUBLIC","verifiedSegmentId":"v1","syncedAt":9}}"""
        val result = reviewResultOf(409, publicReview) as ReviewResult.NotAllowed
        assertEquals("PUBLIC", result.current?.status)
        assertEquals("v1", result.current?.verifiedSegmentId)

        assertEquals(ReviewResult.NotAllowed(null), reviewResultOf(409, """{"error":"x","current":null}"""))
        assertEquals(ReviewResult.NotAllowed(null), reviewResultOf(409, "not json"))
    }

    @Test
    fun theSubmitAndEditLimitsAreLimitReached() {
        val submits = """{"error":"Daily submit limit reached","kind":"submits","limit":10,"resetsAt":86400000}"""
        assertEquals(ReviewResult.LimitReached(86_400_000), reviewResultOf(429, submits))
        val edits = """{"error":"Daily edit limit reached","kind":"edits","limit":200,"resetsAt":7}"""
        assertEquals(ReviewResult.LimitReached(7), reviewResultOf(429, edits))
    }

    @Test
    fun aRaceTheGatewaysRateLimitAndSignInTroubleAreRetried() {
        // A 503 is the backend's "try again" after two writes collided.
        assertThrows(IOException::class.java) { reviewResultOf(503, """{"error":"Try again"}""") }
        assertThrows(IOException::class.java) { reviewResultOf(429, """{"message":"Too Many Requests"}""") }
        assertThrows(SignInRejectedException::class.java) { reviewResultOf(401, "") }
    }

    @Test
    fun anyOtherRefusalIsRejected() {
        assertEquals(ReviewResult.Rejected(400), reviewResultOf(400, """{"error":"Invalid segment id"}"""))
    }

    @Test
    fun parseReviewReadsOnlyReviews() {
        assertTrue(parseReview(submitted) != null)
        assertNull(parseReview("null"))
        assertNull(parseReviewConflict("""{"current":{"kind":"segment","id":"s1"}}"""))
    }
}
