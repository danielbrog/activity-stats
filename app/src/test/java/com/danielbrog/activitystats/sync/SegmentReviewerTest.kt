package com.danielbrog.activitystats.sync

import com.danielbrog.activitystats.account.AccountHttp.HttpException
import com.danielbrog.activitystats.data.SegmentStatus
import java.io.IOException
import java.net.SocketTimeoutException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Sending a batch of submits: what is saved, and when it stops. */
class SegmentReviewerTest {

    /** A server answering each id from [replies]: a result, or an exception to throw. */
    private class FakeApi(private val replies: Map<String, Any>) : SegmentReviewApi {
        val asked = mutableListOf<String>()

        override suspend fun submitSegment(id: String): ReviewResult = reply(id)

        override suspend fun withdrawSegment(id: String): ReviewResult = reply(id)

        private fun reply(id: String): ReviewResult {
            asked += id
            return when (val reply = replies.getValue(id)) {
                is ReviewResult -> reply
                is Exception -> throw reply
                else -> error("bad reply $reply")
            }
        }
    }

    private val saved = mutableListOf<Pair<String, SegmentStatus>>()

    private fun reviewer(api: FakeApi) = SegmentReviewer(api) { review, status -> saved += review.segmentId to status }

    private fun review(id: String, status: String?) = CloudReview(segmentId = id, status = status, syncedAt = 1)

    private fun submit(api: FakeApi, vararg ids: String, stillSignedIn: () -> Boolean = { true }) = runBlocking {
        reviewer(api).run(ids.toList(), SegmentReviewApi::submitSegment, stillSignedIn)
    }

    @Test
    fun eachDoneReviewIsSavedAndCounted() {
        val api = FakeApi(
            mapOf(
                "a" to ReviewResult.Done(review("a", "SUBMITTED")),
                "b" to ReviewResult.Done(review("b", "SUBMITTED")),
            ),
        )
        val report = submit(api, "a", "b")
        assertEquals(2, report.tally.done)
        assertEquals(listOf("a", "b"), report.answered)
        assertEquals(listOf("a" to SegmentStatus.SUBMITTED, "b" to SegmentStatus.SUBMITTED), saved)
    }

    @Test
    fun aRefusalSavesTheServersReviewWhenThereIsOne() {
        val api = FakeApi(
            mapOf("a" to ReviewResult.NotAllowed(review("a", "PUBLIC")), "b" to ReviewResult.NotAllowed(null)),
        )
        val report = submit(api, "a", "b")
        assertEquals(2, report.tally.notAllowed)
        assertEquals(listOf("a" to SegmentStatus.PUBLIC), saved)
    }

    @Test
    fun aStatusThisVersionDoesntKnowIsNotSaved() {
        val report = submit(FakeApi(mapOf("a" to ReviewResult.Done(review("a", "ARCHIVED")))), "a")
        assertEquals(1, report.tally.done)
        assertTrue(saved.isEmpty())
    }

    @Test
    fun theDaysLimitStopsTheBatch() {
        val api =
            FakeApi(mapOf("a" to ReviewResult.LimitReached(9), "b" to ReviewResult.Done(review("b", "SUBMITTED"))))
        val report = submit(api, "a", "b")
        assertTrue(report.tally.limited)
        assertEquals(listOf("a"), api.asked)
        // The server answered for a, so it is unticked; b was never sent.
        assertEquals(listOf("a"), report.answered)
    }

    @Test
    fun aRefusedSignInStopsTheBatch() {
        val api = FakeApi(mapOf("a" to SignInRejectedException(), "b" to ReviewResult.Done(review("b", "SUBMITTED"))))
        val report = submit(api, "a", "b")
        assertTrue(report.tally.signInRejected)
        assertEquals(listOf("a"), api.asked)
        assertTrue(report.answered.isEmpty())
    }

    @Test
    fun noConnectionStopsTheBatchRatherThanWaitingForEachTimeout() {
        val api = FakeApi(mapOf("a" to SocketTimeoutException(), "b" to ReviewResult.Done(review("b", "SUBMITTED"))))
        val report = submit(api, "a", "b")
        assertTrue(report.tally.unreachable)
        assertEquals(listOf("a"), api.asked)
    }

    @Test
    fun aServerErrorOnOneSegmentLetsTheRestGo() {
        val api = FakeApi(mapOf("a" to HttpException(503), "b" to ReviewResult.Done(review("b", "SUBMITTED"))))
        val report = submit(api, "a", "b")
        assertEquals(1, report.tally.failed)
        assertEquals(1, report.tally.done)
        assertEquals(listOf("b"), report.answered)
    }

    @Test
    fun theGatewaysOwnRateLimitStopsTheBatch() {
        val api = FakeApi(mapOf("a" to HttpException(429), "b" to ReviewResult.Done(review("b", "SUBMITTED"))))
        val report = submit(api, "a", "b")
        assertTrue(report.tally.stopped)
        assertEquals(listOf("a"), api.asked)
    }

    @Test
    fun signingOutPartWayStopsTheBatch() {
        val api = FakeApi(mapOf("a" to ReviewResult.Done(review("a", "SUBMITTED")), "b" to IOException("never sent")))
        var signedIn = true
        val report = submit(api, "a", "b") { signedIn.also { signedIn = false } }
        assertEquals(listOf("a"), api.asked)
        assertEquals(1, report.tally.done)
    }
}
