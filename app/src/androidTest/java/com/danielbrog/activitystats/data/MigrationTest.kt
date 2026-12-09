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
 * Runs the real database migrations against the saved schemas (app/schemas), with a ride in
 * the database, and checks it comes through. Room validates each migrated schema too.
 */
@RunWith(AndroidJUnit4::class)
class MigrationTest {

    private val dbName = "migration-test"

    @get:Rule
    val helper = MigrationTestHelper(
        InstrumentationRegistry.getInstrumentation(),
        AppDatabase::class.java,
        listOf(AppDatabase.RenamePauseSegmentToStretch(), AppDatabase.RenameBoxCoordinateColumns()),
    )

    @Test
    fun version6To7KeepsTheRideAndAddsEmptySegmentTables() {
        helper.createDatabase(dbName, 6).use { db ->
            db.execSQL(
                "INSERT INTO activities (id, userId, type, startedAt, endedAt, distanceMeters, movingTimeMs, " +
                    "elapsedTimeMs, avgSpeedMps, maxSpeedMps, elevationGainMeters, title, updatedAt, deletedAt, " +
                    "syncState, trackUploaded) VALUES ('ride-1', NULL, 'ride', 1000, 2000, 1234.5, 900, 1000, " +
                    "1.37, 4.1, 12.0, 'Morning ride', 2000, NULL, 'LOCAL_ONLY', 0)",
            )
            db.execSQL(
                "INSERT INTO track_points (activityId, seq, timestamp, latitude, longitude, altitude, " +
                    "accuracyMeters, speedMps, status, stretch) VALUES ('ride-1', 1, 1000, 43.65, -79.38, " +
                    "100.0, 5.0, 3.0, 'Kept', 1)",
            )
        }

        helper.runMigrationsAndValidate(dbName, 7, true).use { db ->
            db.query("SELECT title, distanceMeters, minLat FROM activities WHERE id = 'ride-1'").use { c ->
                assertTrue(c.moveToFirst())
                assertEquals("Morning ride", c.getString(0))
                assertEquals(1234.5, c.getDouble(1), 0.0)
                // Rides from before segments have no box, so segments ignore them.
                assertTrue(c.isNull(2))
            }
            db.query("SELECT stretch FROM track_points WHERE activityId = 'ride-1'").use { c ->
                assertTrue(c.moveToFirst())
                assertEquals(1, c.getInt(0))
            }
            db.query("SELECT COUNT(*) FROM segments").use { c ->
                c.moveToFirst()
                assertEquals(0, c.getInt(0))
            }
            db.query("SELECT COUNT(*) FROM segment_efforts").use { c ->
                c.moveToFirst()
                assertEquals(0, c.getInt(0))
            }
        }
    }

    @Test
    fun version7To8KeepsSegmentsAsPrivateRideSegments() {
        helper.createDatabase(dbName, 7).use { db ->
            db.execSQL(
                "INSERT INTO segments (id, userId, name, path, distanceMeters, createdAt, updatedAt, deletedAt, " +
                    "syncState) VALUES ('seg-1', NULL, 'Bayview climb', '_p~iF~ps|U_ulLnnqC', 1240.0, 1000, 2000, NULL, 'LOCAL_ONLY')",
            )
            db.execSQL(
                "INSERT INTO segment_efforts (segmentId, activityId, occurrence, startedAt, elapsedMs) " +
                    "VALUES ('seg-1', 'ride-1', 0, 1500, 151000)",
            )
        }

        helper.runMigrationsAndValidate(dbName, 8, true).use { db ->
            db.query(
                "SELECT name, sport, status, submittedAt, verifiedSegmentId FROM segments WHERE id = 'seg-1'",
            ).use { c ->
                assertTrue(c.moveToFirst())
                assertEquals("Bayview climb", c.getString(0))
                assertEquals("ride", c.getString(1))
                assertEquals("PRIVATE", c.getString(2))
                assertTrue(c.isNull(3))
                assertTrue(c.isNull(4))
            }
            db.query("SELECT elapsedMs FROM segment_efforts WHERE segmentId = 'seg-1'").use { c ->
                assertTrue(c.moveToFirst())
                assertEquals(151_000L, c.getLong(0))
            }
            db.query("SELECT COUNT(*) FROM verified_segments").use { c ->
                c.moveToFirst()
                assertEquals(0, c.getInt(0))
            }
            db.query("SELECT COUNT(*) FROM catalog_tiles").use { c ->
                c.moveToFirst()
                assertEquals(0, c.getInt(0))
            }
        }
    }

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

    @Test
    fun everyMigrationFromVersion1KeepsTheRide() {
        helper.createDatabase(dbName, 1).use { db ->
            db.execSQL(
                "INSERT INTO activities (id, userId, type, startedAt, endedAt, distanceMeters, movingTimeMs, " +
                    "elapsedTimeMs, avgSpeedMps, maxSpeedMps, title, updatedAt, deletedAt, syncState) VALUES " +
                    "('ride-1', NULL, 'ride', 1000, 2000, 1234.5, 900, 1000, 1.37, 4.1, 'Morning ride', 2000, NULL, 'LOCAL_ONLY')",
            )
            db.execSQL(
                "INSERT INTO track_points (activityId, seq, timestamp, latitude, longitude, altitude, " +
                    "accuracyMeters, speedMps, status) VALUES ('ride-1', 1, 1000, 43.65, -79.38, 100.0, 5.0, 3.0, 'Kept')",
            )
        }

        helper.runMigrationsAndValidate(dbName, 9, true).use { db ->
            db.query("SELECT title, trackUploaded, elevationGainMeters FROM activities WHERE id = 'ride-1'").use { c ->
                assertTrue(c.moveToFirst())
                assertEquals("Morning ride", c.getString(0))
                assertEquals(0, c.getInt(1)) // added in 5, defaults to false
                assertTrue(c.isNull(2)) // added in 3, worked out at app start
            }
            db.query("SELECT stretch, status FROM track_points WHERE activityId = 'ride-1'").use { c ->
                assertTrue(c.moveToFirst())
                assertEquals(0, c.getInt(0)) // added in 4 as segment, renamed in 6
                assertEquals("Kept", c.getString(1))
            }
        }
    }
}
