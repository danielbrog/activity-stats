package com.danielbrog.activitystats.account

import com.danielbrog.activitystats.BuildConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthConfigTest {

    private val domain = "https://activity-stats-123.auth.us-east-2.amazoncognito.com"
    private val api = "https://abc123.execute-api.us-east-2.amazonaws.com"
    private val client = "1example2client3id4abc"

    @Test
    fun `valid settings give the Cognito endpoints`() {
        val config = AuthConfig.from(domain, client, api)!!
        assertEquals("$domain/oauth2/authorize", config.authorizationEndpoint)
        assertEquals("$domain/oauth2/token", config.tokenEndpoint)
        assertEquals("$domain/oauth2/revoke", config.revokeEndpoint)
        assertEquals("$domain/logout", config.logoutEndpoint)
        assertEquals(api, config.apiUrl)
    }

    @Test
    fun `trailing slashes and spaces are dropped`() {
        val config = AuthConfig.from(" $domain/ ", " $client ", "$api/")!!
        assertEquals(domain, config.domain)
        assertEquals(client, config.clientId)
        assertEquals(api, config.apiUrl)
    }

    @Test
    fun `missing or blank settings mean sign-in isn't set up`() {
        assertNull(AuthConfig.from("", client, api))
        assertNull(AuthConfig.from(domain, "", api))
        assertNull(AuthConfig.from(domain, client, ""))
        assertNull(AuthConfig.from(null, null, null))
        // A copied placeholder isn't a real client id.
        assertNull(AuthConfig.from(domain, "DEFAULT_API_KEY", api))
    }

    @Test
    fun `only https addresses without a query are accepted`() {
        assertNull(AuthConfig.from("http://example.com", client, api))
        assertNull(AuthConfig.from(domain, client, "ftp://example.com"))
        assertNull(AuthConfig.from("not a url", client, api))
        assertNull(AuthConfig.from("$domain?x=1", client, api))
        assertNull(AuthConfig.from(domain, client, "$api#top"))
    }

    @Test
    fun `client ids with odd characters are refused`() {
        assertNull(AuthConfig.from(domain, "abc def", api))
        assertNull(AuthConfig.from(domain, "abc&x=1", api))
        assertNotNull(AuthConfig.from(domain, "ABCdef123", api))
    }

    @Test
    fun `logout sends the user back to the app`() {
        val config = AuthConfig.from(domain, client, api)!!
        assertEquals(
            "$domain/logout?client_id=$client&logout_uri=${BuildConfig.APPLICATION_ID}%3A%2F%2Fauth%2Fsignout",
            config.logoutUrl(),
        )
    }

    @Test
    fun `redirects match the backend's allowed callbacks for each stage`() {
        // Must equal STAGES.prod and STAGES.staging's signInCallback and signOutCallback in
        // backend/lib/stage.ts.
        assertEquals(
            "com.danielbrog.activitystats://auth/callback",
            AuthConfig.signInRedirect("com.danielbrog.activitystats"),
        )
        assertEquals(
            "com.danielbrog.activitystats://auth/signout",
            AuthConfig.signOutRedirect("com.danielbrog.activitystats"),
        )
        assertEquals(
            "com.danielbrog.activitystats.staging://auth/callback",
            AuthConfig.signInRedirect("com.danielbrog.activitystats.staging"),
        )
        assertEquals(
            "com.danielbrog.activitystats.staging://auth/signout",
            AuthConfig.signOutRedirect("com.danielbrog.activitystats.staging"),
        )
    }

    @Test
    fun `this build returns to an address under its own applicationId`() {
        assertTrue(BuildConfig.APPLICATION_ID.startsWith("com.danielbrog.activitystats"))
        assertTrue(AuthConfig.REDIRECT.startsWith("${BuildConfig.APPLICATION_ID}://"))
        assertTrue(AuthConfig.REDIRECT.endsWith("/auth/callback"))
        assertTrue(AuthConfig.SIGN_OUT_REDIRECT.startsWith("${BuildConfig.APPLICATION_ID}://"))
        assertTrue(AuthConfig.SIGN_OUT_REDIRECT.endsWith("/auth/signout"))
    }

    private val plain = AuthConfig.Settings(domain, client, api)
    private val staging = AuthConfig.Settings(
        // Made-up addresses that don't look like real AWS ones, so the secret scan lets them through.
        "https://sign-in.staging.example.test",
        "STAGING123",
        "https://api.staging.example.test",
    )

    @Test
    fun `the staging build uses the staging settings`() {
        val config = AuthConfig.forBuildType("staging", plain, staging)!!
        assertEquals(staging.domain, config.domain)
        assertEquals(staging.clientId, config.clientId)
        assertEquals(staging.apiUrl, config.apiUrl)
    }

    @Test
    fun `every other build uses the plain settings`() {
        for (buildType in listOf("debug", "release")) {
            val config = AuthConfig.forBuildType(buildType, plain, staging)!!
            assertEquals(domain, config.domain)
            assertEquals(client, config.clientId)
            assertEquals(api, config.apiUrl)
        }
    }

    @Test
    fun `the staging build has no sign-in when its own settings are missing, even if the plain ones are set`() {
        val unset = AuthConfig.Settings("NOT_SET", "NOT_SET", "NOT_SET")
        assertNull(AuthConfig.forBuildType("staging", plain, unset))
        assertNotNull(AuthConfig.forBuildType("debug", plain, unset))
    }
}
