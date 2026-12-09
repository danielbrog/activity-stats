package com.danielbrog.activitystats.data

import androidx.room.testing.MigrationTestHelper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Runs the 8 → 9 migration against the saved schemas (app/schemas), with rides and a verified
 * segment in the database, and checks they come through. Room validates the migrated schema too.
 */
@RunWith(AndroidJUnit4::class)
class MigrationTest {

    private val dbName = "migration-test"

    @get:Rule
    val helper = MigrationTestHelper(
        InstrumentationRegistry.getInstrumentation(),
        AppDatabase::class.java,
        listOf(AppDatabase.RenameBoxCoordinateColumns()),
    )

    @Test
    fun version8To9KeepsTheBoxesUnderTheirNewNames() {
        helper.createDatabase(dbName, 8).use { db ->
            db.execSQL(
                "INSERT INTO activities (id, userId, type, startedAt, endedAt, distanceMeters, movingTimeMs, " +
                    "elapsedTimeMs, avgSpeedMps, maxSpeedMps, elevationGainMeters, title, updatedAt, deletedAt, " +
                    "syncState, trackUploaded, minLat, maxLat, minLon, maxLon) VALUES ('ride-1', NULL, 'ride', " +
                    "1000, 2000, 1234.5, 900, 1000, 1.37, 4.1, 12.0, 'Morning ride', 2000, NULL, 'LOCAL_ONLY', 0, " +
                    "43.1, 43.2, -79.4, -79.3)",
            )
            // A ride from before segments: no box.
            db.execSQL(
                "INSERT INTO activities (id, userId, type, startedAt, endedAt, distanceMeters, movingTimeMs, " +
                    "elapsedTimeMs, avgSpeedMps, maxSpeedMps, elevationGainMeters, title, updatedAt, deletedAt, " +
                    "syncState, trackUploaded) VALUES ('ride-2', NULL, 'ride', 3000, 4000, 10.0, 900, 1000, " +
                    "1.0, 2.0, NULL, 'Old ride', 4000, NULL, 'LOCAL_ONLY', 0)",
            )
            db.execSQL(
                "INSERT INTO track_points (activityId, seq, timestamp, latitude, longitude, altitude, " +
                    "accuracyMeters, speedMps, status, stretch) VALUES ('ride-1', 1, 1000, 43.15, -79.35, " +
                    "100.0, 5.0, 3.0, 'Kept', 0)",
            )
            db.execSQL(
                "INSERT INTO verified_segments (id, name, path, distanceMeters, sport, minLat, maxLat, minLon, " +
                    "maxLon, version, verifiedAt, updatedAt, cachedAt) VALUES ('v-1', 'Bayview climb', " +
                    "'_p~iF~ps|U_ulLnnqC', 1240.0, 'ride', 38.5, 40.7, -120.95, -120.2, 1, 1000, 1000, 1000)",
            )
        }

        helper.runMigrationsAndValidate(dbName, 9, true).use { db ->
            // Four different values, so a swapped column would show.
            db.query(
                "SELECT minLatitude, maxLatitude, minLongitude, maxLongitude FROM activities WHERE id = 'ride-1'",
            ).use { c ->
                assertTrue(c.moveToFirst())
                assertEquals(43.1, c.getDouble(0), 0.0)
                assertEquals(43.2, c.getDouble(1), 0.0)
                assertEquals(-79.4, c.getDouble(2), 0.0)
                assertEquals(-79.3, c.getDouble(3), 0.0)
            }
            db.query(
                "SELECT minLatitude, maxLatitude, minLongitude, maxLongitude FROM activities WHERE id = 'ride-2'",
            ).use { c ->
                assertTrue(c.moveToFirst())
                for (i in 0..3) assertTrue(c.isNull(i))
            }
            db.query("SELECT latitude FROM track_points WHERE activityId = 'ride-1'").use { c ->
                assertTrue(c.moveToFirst())
                assertEquals(43.15, c.getDouble(0), 0.0)
            }
            db.query(
                "SELECT name, minLatitude, maxLatitude, minLongitude, maxLongitude FROM verified_segments " +
                    "WHERE id = 'v-1'",
            ).use { c ->
                assertTrue(c.moveToFirst())
                assertEquals("Bayview climb", c.getString(0))
                assertEquals(38.5, c.getDouble(1), 0.0)
                assertEquals(40.7, c.getDouble(2), 0.0)
                assertEquals(-120.95, c.getDouble(3), 0.0)
                assertEquals(-120.2, c.getDouble(4), 0.0)
            }
            // The table copy keeps the indices.
            db.query(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'activities' " +
                    "AND name IN ('index_activities_endedAt', 'index_activities_startedAt')",
            ).use { c -> assertEquals(2, c.count) }
            // And no column keeps its old name.
            for (table in listOf("activities", "verified_segments")) {
                db.query("PRAGMA table_info($table)").use { c ->
                    val names = buildList { while (c.moveToNext()) add(c.getString(c.getColumnIndexOrThrow("name"))) }
                    assertTrue(names.containsAll(listOf("minLatitude", "maxLatitude", "minLongitude", "maxLongitude")))
                    assertTrue(names.none { it in listOf("minLat", "maxLat", "minLon", "maxLon") })
                }
            }
        }
    }
}
