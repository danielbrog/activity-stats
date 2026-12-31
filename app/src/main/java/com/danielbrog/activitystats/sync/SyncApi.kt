package com.danielbrog.activitystats.sync

import com.danielbrog.activitystats.account.AccountHttp.HttpException
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable

/** What happened to a summary sent with `PUT /activities/{id}`. */
sealed interface PutResult {
    /** Saved: the cloud now has this copy. See [parseStoredUpdatedAt] for [storedUpdatedAt]. */
    data class Applied(val storedUpdatedAt: Long? = null) : PutResult

    /** The cloud's copy is newer (a 409), so it was kept; here it is. */
    data class Newer(val cloud: CloudCopy) : PutResult

    /** The server refused this ride; retrying won't help. */
    data class Rejected(val code: Int) : PutResult
}

/** What happened to a segment sent with `PUT /segments/{id}`. */
sealed interface SegmentPutResult {
    /** Saved: the cloud now has this copy. See [parseStoredUpdatedAt] for [storedUpdatedAt]. */
    data class Applied(val storedUpdatedAt: Long? = null) : SegmentPutResult

    /** The cloud's copy is newer (a 409), so it was kept; here it is. */
    data class Newer(val cloud: CloudSegment) : SegmentPutResult

    /**
     * The cloud's copy has a different line or sport (a 400 with the copy). A line never changes
     * on a phone, so this means the two disagree; the cloud's copy is taken whole.
     */
    data class LineChanged(val cloud: CloudSegment) : SegmentPutResult

    /** The server refused this segment; retrying won't help. */
    data class Rejected(val code: Int) : SegmentPutResult
}

/**
 * What a reply to `POST /segments/{id}/submit` or `/withdraw` means. A sealed interface: every
 * kind of result is listed here, so a `when` over one must handle them all. Network trouble and
 * replies worth retrying are an [IOException] instead.
 */
sealed interface ReviewResult {
    /** Done, or it already was (a repeat is harmless): the review as the server now has it. */
    data class Done(val review: CloudReview) : ReviewResult

    /** The segment isn't on the server, or is deleted there (a 404). */
    data object NotFound : ReviewResult

    /** Its review status doesn't allow this (a 409); [current] is the server's, null if none. */
    data class NotAllowed(val current: CloudReview?) : ReviewResult

    /** Today's submits (or edits, for a withdraw) are used up; the server counts again from [resetsAt]. */
    data class LimitReached(val resetsAt: Long) : ReviewResult

    /** Refused for another reason; retrying won't help. */
    data class Rejected(val code: Int) : ReviewResult
}

/**
 * The server refused a request for one ride in a way retrying won't fix. Only that ride is
 * skipped. Network trouble is an [IOException] instead, which means "try again later".
 */
class RejectedException(val code: Int) : Exception("Rejected with HTTP $code")

/**
 * This account has uploaded its new rides for the week; the server counts again from
 * [resetsAt] (Monday 00:00 UTC). Not a failure: the ride waits, and goes up after that.
 */
class RideLimitReachedException(val resetsAt: Long) : Exception("Weekly ride limit reached")

/**
 * This account has downloaded its tracks for the day; the server counts again from
 * [resetsAt] (the next 00:00 UTC). Not a failure: the download stops and carries on after that.
 */
class DownloadLimitReachedException(val resetsAt: Long) : Exception("Daily download limit reached")

/**
 * This account has saved its edits for the day (renames and deletes of rides, segment saves);
 * the server counts again from [resetsAt] (the next 00:00 UTC). Not a failure: the edit waits,
 * and goes up after that.
 */
class EditLimitReachedException(val resetsAt: Long) : Exception("Daily edit limit reached")

/**
 * A usage limit's reply: which limit ([kind]: `rides`, `downloads`, `edits` or `submits`; null from a
 * backend from before kinds, which only had the ride limit), and when it resets.
 */
internal class UsageLimit(val kind: String?, val resetsAt: Long)

/**
 * The usage limit [body] reports, if it is a limit's reply: a 429 with `limit` and `resetsAt`.
 * Null for anything else, like API Gateway's own rate-limit 429, which only means "slow down"
 * and is retried. Plain Kotlin, unit-tested.
 */
internal fun usageLimitOf(code: Int, body: String): UsageLimit? {
    if (code != 429) return null
    // Neither call suspends, so runCatching can't swallow a coroutine cancellation.
    val reply = runCatching { RideSummary.json.decodeFromString(LimitJson.serializer(), body) }.getOrNull()
    val resetsAt = reply?.resetsAt ?: return null
    return if (reply.limit != null) UsageLimit(reply.kind, resetsAt) else null
}

/**
 * The exception for a limit's reply to a ride summary, or null for any other reply. A summary
 * can reach either limit: a new ride the weekly ride limit, a rename or delete the daily edit
 * limit. A reply without a kind is the ride limit, the only one an older backend had. Any
 * other kind holds back just this ride, as an edit does, rather than every new ride.
 */
internal fun summaryLimitOf(code: Int, body: String): Exception? = usageLimitOf(code, body)?.let {
    when (it.kind) {
        null, RIDES_KIND -> RideLimitReachedException(it.resetsAt)
        else -> EditLimitReachedException(it.resetsAt)
    }
}

private const val RIDES_KIND = "rides"

@Serializable
private class LimitJson(val limit: Int? = null, val kind: String? = null, val resetsAt: Long? = null)

/**
 * The API didn't accept the sign-in token (a 401). The worker asks for a new token before
 * the next try, rather than retrying with the same one.
 */
class SignInRejectedException : IOException("Sign-in token not accepted")

/** How to treat a reply's status code. */
internal enum class Outcome { Ok, Retry, Skip }

/**
 * Sorts a status code into success, try again later, or give up on this ride. Plain Kotlin,
 * unit-tested, since getting it wrong either drops rides or gets them stuck.
 */
internal fun outcomeOf(code: Int): Outcome = when {
    code in 200..299 -> Outcome.Ok
    // Sign-in trouble (a new token is fetched next run), timeouts, rate limits, server errors.
    code == 401 || code == 403 || code == 408 || code == 429 || code >= 500 -> Outcome.Retry
    else -> Outcome.Skip
}

/**
 * True for a server error that may only be about the one ride or segment sent, so a sync skips
 * it, carries on and tries it again later. The other codes worth retrying (a refused sign-in,
 * "slow down") would meet every request alike, so they stop the sync, as no answer at all does.
 */
internal fun concernsOneItem(code: Int) = code == 408 || code >= 500

/**
 * Tells one bad item from a server in trouble: after [MAX_IN_A_ROW] server errors with no other
 * answer in between, a step stops sending. One per step. Plain Kotlin, unit-tested.
 */
internal class ServerErrorStreak {
    private var inARow = 0

    /** Call after each item sent, with whether it got a server error. True once the step should stop. */
    fun reached(serverError: Boolean): Boolean {
        inARow = if (serverError) inARow + 1 else 0
        return inARow >= MAX_IN_A_ROW
    }

    companion object {
        const val MAX_IN_A_ROW = 10
    }
}

/** The exception for a reply worth retrying: a new sign-in for a 401, a plain HTTP error otherwise. */
internal fun retryFor(code: Int): IOException = if (code == 401) SignInRejectedException() else HttpException(code)

/**
 * What a reply to `PUT /segments/{id}` means. Plain Kotlin, unit-tested. A 409 carrying the
 * stored copy means the cloud's is newer; a 400 carrying it means its line or sport differs.
 * Either without a copy, like any other 4xx, is a refusal. Throws [EditLimitReachedException]
 * past the day's edits (every segment save is one), and an [IOException] for a reply worth
 * retrying.
 */
internal fun segmentPutResultOf(code: Int, body: String): SegmentPutResult {
    usageLimitOf(code, body)?.let { throw EditLimitReachedException(it.resetsAt) }
    if (code == 409) {
        return parseSegmentConflict(body)?.let { SegmentPutResult.Newer(it) } ?: SegmentPutResult.Rejected(code)
    }
    if (code == 400) parseSegmentConflict(body)?.let { return SegmentPutResult.LineChanged(it) }
    return when (outcomeOf(code)) {
        Outcome.Ok -> SegmentPutResult.Applied(parseStoredUpdatedAt(body))
        Outcome.Retry -> throw retryFor(code)
        Outcome.Skip -> SegmentPutResult.Rejected(code)
    }
}

/**
 * What a reply to `POST /segments/{id}/submit` or `/withdraw` means. Plain Kotlin, unit-tested.
 * Any limit's 429 (`submits` for a submit, `edits` for a withdraw) is [ReviewResult.LimitReached];
 * a 200 without a review in it is treated as a refusal. Throws an [IOException] for a reply worth
 * retrying (a 503 after a race among them).
 */
internal fun reviewResultOf(code: Int, body: String): ReviewResult {
    usageLimitOf(code, body)?.let { return ReviewResult.LimitReached(it.resetsAt) }
    if (code == 404) return ReviewResult.NotFound
    if (code == 409) return ReviewResult.NotAllowed(parseReviewConflict(body))
    return when (outcomeOf(code)) {
        Outcome.Ok -> parseReview(body)?.let { ReviewResult.Done(it) } ?: ReviewResult.Rejected(code)
        Outcome.Retry -> throw retryFor(code)
        Outcome.Skip -> ReviewResult.Rejected(code)
    }
}

/**
 * What a reply to `GET /activities/{id}/track` means. Plain Kotlin, unit-tested: the file's
 * bytes, or null if it has none yet (404). Throws [DownloadLimitReachedException] past the
 * day's limit, an [IOException] for a reply worth retrying (API Gateway's own 429 among them),
 * and [RejectedException] for a file the server won't send, like one too large (413).
 */
internal fun trackReplyOf(code: Int, body: ByteArray): ByteArray? {
    if (code == 404) return null
    // Only a 429 is read as text: a track file can be megabytes.
    if (code == 429) usageLimitOf(code, body.decodeToString())?.let { throw DownloadLimitReachedException(it.resetsAt) }
    return when (outcomeOf(code)) {
        Outcome.Ok -> body
        Outcome.Retry -> throw retryFor(code)
        Outcome.Skip -> throw RejectedException(code)
    }
}

/** The sync API calls the upload and download need. An interface, so tests can use a fake server. */
interface SyncApi {
    suspend fun putActivity(id: String, summary: RideSummary): PutResult

    /**
     * Sends ride [id]'s gzipped track file. The server checks it (size, format, sane values)
     * before storing it, and refuses a file it won't store with a 4xx.
     */
    suspend fun uploadTrack(id: String, bytes: ByteArray)

    /**
     * One page of the rides saved after [since] (server time), oldest first. [page] is the
     * previous page's `nextCursor`, or null for the first page; [since] stays the same across pages.
     */
    suspend fun listActivities(since: Long, page: String?): CloudPage

    /**
     * Ride [id]'s gzipped track file, or null if it has none yet (404). Each download counts
     * towards the day's limit; past it, throws [DownloadLimitReachedException].
     */
    suspend fun downloadTrack(id: String): ByteArray?
}

/** The segment sync calls. Separate from [SyncApi], so the ride tests' fakes don't need them. */
interface SegmentSyncApi {
    suspend fun putSegment(id: String, segment: SegmentUpload): SegmentPutResult

    /**
     * One page of the segment and review items saved after [since] (server time), oldest first.
     * [page] is the previous page's `nextCursor`, or null for the first; [since] stays the same.
     */
    suspend fun listSegments(since: Long, page: String?): CloudSegmentPage
}

/** Submitting a segment for review and withdrawing it, asked for from the screen, not the sync. */
interface SegmentReviewApi {
    suspend fun submitSegment(id: String): ReviewResult

    suspend fun withdrawSegment(id: String): ReviewResult
}

/**
 * [SyncApi], [SegmentSyncApi] and [SegmentReviewApi] over HTTPS with [HttpURLConnection], like
 * [com.danielbrog.activitystats.account.AccountHttp]. [accessToken] must be fresh: it lasts an
 * hour, longer than one sync takes.
 */
class HttpSyncApi(private val apiUrl: String, private val accessToken: String) :
    SyncApi,
    SegmentSyncApi,
    SegmentReviewApi {

    override suspend fun putActivity(id: String, summary: RideSummary): PutResult {
        val (code, reply) = request("PUT", "$apiUrl/activities/$id", summary.toJson().toByteArray(), JSON_HEADERS)
        val body = reply.decodeToString()
        summaryLimitOf(code, body)?.let { throw it }
        if (code == 409) return parseConflict(body)?.let { PutResult.Newer(it) } ?: PutResult.Rejected(code)
        return when (outcomeOf(code)) {
            Outcome.Ok -> PutResult.Applied(parseStoredUpdatedAt(body))
            Outcome.Retry -> throw retryFor(code)
            Outcome.Skip -> PutResult.Rejected(code)
        }
    }

    override suspend fun uploadTrack(id: String, bytes: ByteArray) {
        val headers = mapOf("Content-Type" to TrackFile.CONTENT_TYPE)
        val (code, reply) = request("PUT", "$apiUrl/activities/$id/track", bytes, headers)
        usageLimitOf(code, reply.decodeToString())?.let { throw RideLimitReachedException(it.resetsAt) }
        throwUnlessOk(code)
    }

    override suspend fun listActivities(since: Long, page: String?): CloudPage {
        val cursor = page?.let { "&cursor=" + URLEncoder.encode(it, Charsets.UTF_8.name()) } ?: ""
        val (code, body) = request("GET", "$apiUrl/activities?since=$since$cursor", null, emptyMap())
        throwUnlessOk(code)
        return parsePage(body.decodeToString())
    }

    override suspend fun downloadTrack(id: String): ByteArray? {
        val (code, body) = request("GET", "$apiUrl/activities/$id/track", null, emptyMap())
        return trackReplyOf(code, body)
    }

    override suspend fun putSegment(id: String, segment: SegmentUpload): SegmentPutResult {
        val (code, reply) = request("PUT", "$apiUrl/segments/$id", segment.toJson().toByteArray(), JSON_HEADERS)
        return segmentPutResultOf(code, reply.decodeToString())
    }

    override suspend fun listSegments(since: Long, page: String?): CloudSegmentPage {
        val cursor = page?.let { "&cursor=" + URLEncoder.encode(it, Charsets.UTF_8.name()) } ?: ""
        val (code, body) = request("GET", "$apiUrl/segments?since=$since$cursor", null, emptyMap())
        throwUnlessOk(code)
        return parseSegmentPage(body.decodeToString())
    }

    override suspend fun submitSegment(id: String): ReviewResult =
        postSegmentReviewAction("$apiUrl/segments/$id/submit")

    override suspend fun withdrawSegment(id: String): ReviewResult =
        postSegmentReviewAction("$apiUrl/segments/$id/withdraw")

    /**
     * Sends a submit or withdraw (a POST with no body: both routes take everything from the
     * token and the path) and reads the reply.
     */
    private suspend fun postSegmentReviewAction(url: String): ReviewResult {
        val (code, reply) = request("POST", url, ByteArray(0), emptyMap())
        return reviewResultOf(code, reply.decodeToString())
    }

    /**
     * Sends one request and returns the status code and the reply's bytes. Only sends a body
     * when there is one: opening one at all turns a GET into a POST in [HttpURLConnection].
     */
    private suspend fun request(
        method: String,
        url: String,
        body: ByteArray?,
        headers: Map<String, String>,
    ): Pair<Int, ByteArray> = withContext(Dispatchers.IO) {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = TIMEOUT_MS
            connection.readTimeout = TIMEOUT_MS
            connection.requestMethod = method
            connection.setRequestProperty("Authorization", "Bearer $accessToken")
            headers.forEach { (name, value) -> connection.setRequestProperty(name, value) }
            if (body != null) {
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(body.size)
                connection.outputStream.use { it.write(body) }
            }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            code to (stream?.use { it.readBytes() } ?: ByteArray(0))
        } finally {
            connection.disconnect()
        }
    }

    /** Returns on success; otherwise throws the exception that says whether to retry or skip. */
    private fun throwUnlessOk(code: Int) {
        when (outcomeOf(code)) {
            Outcome.Ok -> Unit
            Outcome.Retry -> throw retryFor(code)
            Outcome.Skip -> throw RejectedException(code)
        }
    }

    private companion object {
        const val TIMEOUT_MS = 30_000
        val JSON_HEADERS = mapOf("Content-Type" to "application/json")
    }
}
