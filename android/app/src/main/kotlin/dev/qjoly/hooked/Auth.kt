package dev.qjoly.hooked

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/**
 * The device token (`hkd_…`) this app presents to a hooked with access control on, and what a
 * refusal for want of it reads as. Every request and event stream to the configured service goes
 * through [open] (or adds [header] itself), so it carries `Authorization: Bearer <token>`. Without a
 * token nothing is added: a hooked with auth off answers as before. The token itself is kept by
 * [TokenStore], encrypted with a key of the Android Keystore.
 */
object Auth {
    /** Where the user enters the token, named in every refusal. */
    const val WHERE = "Settings → Server (or open a pairing link)"
    const val REQUIRED = "This hooked requires a device token: enter it in $WHERE"

    @Volatile var token: String? = null

    fun clean(t: String?): String? = t?.trim()?.takeIf { it.isNotEmpty() }

    /** The `Authorization` value for a token, null without one. */
    fun bearer(t: String?): String? = clean(t)?.let { "Bearer $it" }

    fun authorize(c: HttpURLConnection, t: String? = token) {
        bearer(t)?.let { c.setRequestProperty("Authorization", it) }
    }

    /** A connection to the configured service, with the token when there is one. */
    fun open(url: String, t: String? = token): HttpURLConnection =
        (URL(url).openConnection() as HttpURLConnection).also { authorize(it, t) }

    /**
     * The message for an answer of `code` whose body said `error`, or null when it is no refusal of
     * the credential. A 403 that is not about the token (the hub's read-only machines) keeps the
     * server's own words.
     */
    fun refusal(code: Int, error: String?): String? {
        val said = error?.trim()?.takeIf { it.isNotEmpty() }
        return when {
            code == 401 -> REQUIRED
            code != 403 -> null
            said == null -> "Refused (403): this device token may not do that. Change it in $WHERE"
            said.contains("token", ignoreCase = true) -> "${said.replaceFirstChar(Char::uppercase)}: enter a token with the drive scope in $WHERE"
            else -> null
        }
    }

    /** A pairing code as the service compares it: `XXXX-XXXX`, case and separators ignored. */
    fun normalizeCode(code: String): String? {
        val c = code.filter { it.isLetterOrDigit() && it.code < 128 }.uppercase()
        return if (c.length == 8) "${c.take(4)}-${c.drop(4)}" else null
    }

    /** What a refused exchange reads as, from its status, its `error` and its `Retry-After`. */
    fun pairRefusal(code: Int, error: String?, retryAfter: String?): String {
        val said = error?.trim()?.takeIf { it.isNotEmpty() }
        return when (code) {
            401 -> "${said ?: "This pairing code is unknown, expired or already used"}: create a new one in that hooked's Settings → Access"
            429 -> retryAfter?.trim()?.toLongOrNull()?.let { "Too many pairing attempts: try again in $it s" }
                ?: "Too many pairing attempts: try again later"
            404 -> "This hooked does not know pairing codes: update it, or enter a token instead"
            400 -> "The service refused the code: ${said ?: "bad request"}"
            else -> said?.let { "Pairing failed: $it" } ?: "Pairing failed (HTTP $code)"
        }
    }

    /**
     * `POST <base>/api/auth/pair` with a one-time code: the device token it gives, named `name` on
     * the service. Public, so no token is sent. Blocking: call it off the main thread.
     */
    fun exchangeCode(base: String, code: String, name: String): String {
        val norm = normalizeCode(code) ?: throw IOException("A pairing code reads XXXX-XXXX")
        val c = URL("$base/api/auth/pair").openConnection() as HttpURLConnection
        try {
            c.requestMethod = "POST"
            c.connectTimeout = 10_000
            c.readTimeout = 15_000
            c.doOutput = true
            c.setRequestProperty("Accept", "application/json")
            c.setRequestProperty("Content-Type", "application/json")
            val payload = JsonObject(mapOf("code" to JsonPrimitive(norm), "name" to JsonPrimitive(name)))
            c.outputStream.use { it.write(payload.toString().toByteArray()) }
            val status = c.responseCode
            val raw = (if (status in 200..299) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() }.orEmpty()
            val j = runCatching { Json.parseToJsonElement(raw).jsonObject }.getOrNull()
            fun field(k: String) = runCatching { j?.get(k)?.jsonPrimitive?.contentOrNull }.getOrNull()
            if (status != 200 || field("ok") == "false") {
                throw IOException(pairRefusal(if (status == 200) 401 else status, field("error"), c.getHeaderField("Retry-After")))
            }
            return clean(field("token")) ?: throw IOException("The service answered without a token")
        } finally {
            c.disconnect()
        }
    }
}
