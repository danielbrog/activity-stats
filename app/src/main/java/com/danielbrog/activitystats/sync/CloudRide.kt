package com.danielbrog.activitystats.sync

import com.danielbrog.activitystats.data.ActivityEntity
import com.danielbrog.activitystats.data.SyncState
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/**
 * One ride as `GET /activities` lists it: the summary the phone uploaded, its `id`, and
 * `syncedAt`, the server's time of the last save, which the download picks up from.
 */
@Serializable
data class CloudRide(
    val id: String,
    val type: String,
    val startedAt: Long,
    val endedAt: Long? = null,
    val distanceMeters: Double,
    val movingTimeMs: Long,
    val elapsedTimeMs: Long,
    val avgSpeedMps: Double,
    val maxSpeedMps: Double,
    val elevationGainMeters: Double? = null,
    val title: String,
    val updatedAt: Long,
    val deletedAt: Long? = null,
    val syncedAt: Long,
) {
    /** The editable fields, for taking the cloud's copy of a ride already on the phone. */
    fun toCloudCopy() = CloudCopy(title = title, updatedAt = updatedAt, deletedAt = deletedAt)

    /**
     * The ride as saved on this phone after downloading it: owned by [userId], already in sync,
     * and with its track already in the cloud, so this phone never uploads it again.
     */
    fun toEntity(userId: String) = ActivityEntity(
        id = id,
        userId = userId,
        type = type,
        startedAt = startedAt,
        endedAt = endedAt,
        distanceMeters = distanceMeters,
        movingTimeMs = movingTimeMs,
        elapsedTimeMs = elapsedTimeMs,
        avgSpeedMps = avgSpeedMps,
        maxSpeedMps = maxSpeedMps,
        elevationGainMeters = elevationGainMeters,
        title = title,
        updatedAt = updatedAt,
        deletedAt = deletedAt,
        syncState = SyncState.SYNCED,
        trackUploaded = true,
    )
}

/**
 * One page of `GET /activities`, oldest `syncedAt` first; [nextCursor] is null on the last page.
 * A null item is a ride this version couldn't read. It keeps its place in the order, so the
 * download knows not to move its cursor past it.
 */
data class CloudPage(val items: List<CloudRide?>, val nextCursor: String? = null)

/**
 * A listing page's outer shape, for rides and segments: its items are read one by one, so a bad
 * one can't fail the page. Read by a serializer, so any other shape is a SerializationException.
 */
@Serializable
internal class RawPage(val items: List<JsonObject>, val nextCursor: String? = null)

/** This item read with [reader], or null if it isn't what the backend should send. */
internal fun <T> JsonObject.readOrNull(reader: DeserializationStrategy<T>): T? = try {
    RideSummary.json.decodeFromJsonElement(reader, this)
} catch (e: IllegalArgumentException) {
    null // SerializationException is one of these
}

/** Reads a page of `GET /activities`. Throws a SerializationException if it isn't a page at all. */
internal fun parsePage(body: String): CloudPage {
    val raw = RideSummary.json.decodeFromString(RawPage.serializer(), body)
    return CloudPage(raw.items.map { it.readOrNull(CloudRide.serializer()) }, raw.nextCursor)
}
