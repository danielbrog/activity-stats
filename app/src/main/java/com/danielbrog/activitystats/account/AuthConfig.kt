package com.danielbrog.activitystats.account

import com.danielbrog.activitystats.BuildConfig
import java.net.URI
import java.net.URLEncoder

/**
 * Where the app signs in and syncs: the Activity Stats backend's Cognito sign-in page, the
 * app's client id there, and the sync API. Read from local.properties at build time (see
 * secrets.defaults.properties): the staging build uses the STAGING_* settings, every other
 * build the plain ones. None of it is secret.
 */
data class AuthConfig(
    /** The hosted sign-in page's base address, like https://x.auth.us-east-2.amazoncognito.com. */
    val domain: String,
    val clientId: String,
    /** The sync API's base address. */
    val apiUrl: String,
) {
    val authorizationEndpoint: String get() = "$domain/oauth2/authorize"
    val tokenEndpoint: String get() = "$domain/oauth2/token"
    val revokeEndpoint: String get() = "$domain/oauth2/revoke"

    /** Clears Cognito's own sign-in cookie, so the next sign-in asks for an account again. */
    val logoutEndpoint: String get() = "$domain/logout"

    /** The query Cognito's logout page needs to send the user back to the app. */
    val logoutParameters: Map<String, String>
        get() = mapOf("client_id" to clientId, "logout_uri" to SIGN_OUT_REDIRECT)

    /** The three settings as they come from BuildConfig, before they are checked. */
    internal data class Settings(val domain: String?, val clientId: String?, val apiUrl: String?)

    /** The full logout address, for tests and logs. */
    fun logoutUrl(): String = logoutEndpoint + "?" + logoutParameters.entries.joinToString("&") { (k, v) ->
        "$k=${URLEncoder.encode(v, Charsets.UTF_8.name())}"
    }

    companion object {
        /**
         * Where the sign-in and sign-out pages send the user back to: this build's own link scheme,
         * its applicationId, so the staging app and the normal app never catch each other's.
         * Must match signInCallback and signOutCallback in backend/lib/stage.ts.
         */
        val REDIRECT = signInRedirect(BuildConfig.APPLICATION_ID)
        val SIGN_OUT_REDIRECT = signOutRedirect(BuildConfig.APPLICATION_ID)
        val SCOPES = listOf("openid", "email", "profile")

        fun signInRedirect(applicationId: String) = "$applicationId://auth/callback"

        fun signOutRedirect(applicationId: String) = "$applicationId://auth/signout"

        /** The build type that talks to the staging backend (see app/build.gradle.kts). */
        const val STAGING_BUILD_TYPE = "staging"

        /** This build's settings, or null when sign-in isn't set up in it. */
        val current: AuthConfig? by lazy {
            forBuildType(
                BuildConfig.BUILD_TYPE,
                plain = Settings(BuildConfig.COGNITO_DOMAIN, BuildConfig.COGNITO_CLIENT_ID, BuildConfig.SYNC_API_URL),
                staging = Settings(
                    BuildConfig.STAGING_COGNITO_DOMAIN,
                    BuildConfig.STAGING_COGNITO_CLIENT_ID,
                    BuildConfig.STAGING_SYNC_API_URL,
                ),
            )
        }

        /** The staging build uses the [staging] settings, every other build the [plain] ones. */
        internal fun forBuildType(buildType: String, plain: Settings, staging: Settings): AuthConfig? {
            val chosen = if (buildType == STAGING_BUILD_TYPE) staging else plain
            return from(chosen.domain, chosen.clientId, chosen.apiUrl)
        }

        /**
         * Checks the three settings, and returns null if any is missing or isn't usable: blank,
         * a placeholder, or an address that isn't https. Trailing slashes are dropped.
         */
        fun from(domain: String?, clientId: String?, apiUrl: String?): AuthConfig? {
            val d = httpsBase(domain) ?: return null
            val api = httpsBase(apiUrl) ?: return null
            val id = clientId?.trim().orEmpty()
            if (!CLIENT_ID.matches(id)) return null
            return AuthConfig(d, id, api)
        }

        private val CLIENT_ID = Regex("^[A-Za-z0-9]{1,128}$")

        private fun httpsBase(value: String?): String? {
            val text = value?.trim()?.trimEnd('/') ?: return null
            if (text.isEmpty()) return null
            val uri = try {
                URI(text)
            } catch (_: Exception) {
                return null
            }
            if (uri.scheme != "https" || uri.host.isNullOrEmpty()) return null
            if (uri.rawQuery != null || uri.rawFragment != null) return null
            return text
        }
    }
}
