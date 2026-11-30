package dev.qjoly.hooked

import com.sun.net.httpserver.HttpServer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException
import java.net.InetSocketAddress

class AuthTest {
    @Test fun `the bearer header needs a token`() {
        assertEquals("Bearer hkd_x", Auth.bearer(" hkd_x "))
        assertNull(Auth.bearer("  "))
        assertNull(Auth.bearer(null))
    }

    @Test fun `a pairing code ignores case and separators`() {
        assertEquals("ABCD-EFGH", Auth.normalizeCode("abcd-efgh"))
        assertEquals("ABCD-EFGH", Auth.normalizeCode(" AbCd EfGh "))
        assertEquals("ABCD-EFGH", Auth.normalizeCode("ABCDEFGH"))
        assertNull(Auth.normalizeCode("ABC-EFGH"))
        assertNull(Auth.normalizeCode("ABCD-EFGHI"))
    }

    @Test fun `a refusal says where the token goes`() {
        assertEquals(Auth.REQUIRED, Auth.refusal(401, "unauthorized"))
        assertTrue(Auth.refusal(403, "this token is read-only")!!.startsWith("This token is read-only: enter a token with the drive scope in Settings → Server"))
        assertTrue(Auth.refusal(403, null)!!.contains("Settings → Server"))
        // The hub's own refusals keep their words.
        assertNull(Auth.refusal(403, "Sessions of machine \"Laptop\" are read-only until multiMachineDrive is on"))
        assertNull(Auth.refusal(404, null))
        assertNull(Auth.refusal(200, null))
    }

    @Test fun `a refused exchange says what to do`() {
        assertTrue(Auth.pairRefusal(401, "Code expired", null).startsWith("Code expired: create a new one"))
        assertTrue(Auth.pairRefusal(401, null, null).contains("unknown, expired or already used"))
        assertTrue(Auth.pairRefusal(429, null, "30").contains("30 s"))
        assertTrue(Auth.pairRefusal(429, null, null).contains("later"))
        assertTrue(Auth.pairRefusal(404, null, null).contains("update it, or enter a token"))
        assertTrue(Auth.pairRefusal(500, null, null).contains("HTTP 500"))
    }

    /** What the local server saw: the request body and its `Authorization` header. */
    private class Seen(var body: String = "", var auth: String? = null)

    /** Runs `block` against a local server answering `POST /api/auth/pair` with `status`, `body` and `headers`. */
    private fun withServer(status: Int, body: String, headers: Map<String, String> = emptyMap(), block: (String) -> Unit): Seen {
        val seen = Seen()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/auth/pair") { ex ->
            seen.body = ex.requestBody.readBytes().decodeToString()
            seen.auth = ex.requestHeaders.getFirst("Authorization")
            headers.forEach { (k, v) -> ex.responseHeaders.add(k, v) }
            ex.responseHeaders.add("Content-Type", "application/json")
            val bytes = body.toByteArray()
            ex.sendResponseHeaders(status, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            block("http://127.0.0.1:${server.address.port}")
        } finally {
            server.stop(0)
        }
        return seen
    }

    @Test fun `a code is exchanged for a token`() {
        Auth.token = "hkd_old"
        try {
            val seen = withServer(200, """{"ok":true,"token":"hkd_new","scopes":["read","drive"],"name":"tab"}""") { base ->
                assertEquals("hkd_new", Auth.exchangeCode(base, "abcd efgh", "tab"))
            }
            assertEquals(JsonObject(mapOf("code" to JsonPrimitive("ABCD-EFGH"), "name" to JsonPrimitive("tab"))), Json.parseToJsonElement(seen.body))
            // Public: the stored token is not sent along.
            assertNull(seen.auth)
        } finally {
            Auth.token = null
        }
    }

    private fun refused(status: Int, body: String, headers: Map<String, String> = emptyMap()): String {
        var msg = ""
        withServer(status, body, headers) { base ->
            try {
                Auth.exchangeCode(base, "ABCD-EFGH", "tab")
                fail("expected a refusal")
            } catch (e: IOException) {
                msg = e.message.orEmpty()
            }
        }
        return msg
    }

    @Test fun `a refused code gives the reason`() {
        assertTrue(refused(401, """{"ok":false,"error":"Unknown code"}""").startsWith("Unknown code"))
        assertTrue(refused(429, """{"ok":false}""", mapOf("Retry-After" to "12")).contains("12 s"))
        assertTrue(refused(404, "{}").contains("update it"))
        assertTrue(refused(200, """{"ok":true}""").contains("without a token"))
    }

    @Test fun `the token rides on every connection`() {
        val got = mutableListOf<String?>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/stream") { ex ->
            got += ex.requestHeaders.getFirst("Authorization")
            ex.sendResponseHeaders(204, -1)
            ex.close()
        }
        server.start()
        try {
            val url = "http://127.0.0.1:${server.address.port}/api/stream"
            for (t in listOf("hkd_x", null)) Auth.open(url, t).run { responseCode; disconnect() }
        } finally {
            server.stop(0)
        }
        // Without a token nothing is added: a hooked with auth off answers as before.
        assertEquals(listOf("Bearer hkd_x", null), got)
    }

    @Test(expected = IOException::class)
    fun `a malformed code never leaves the device`() {
        Auth.exchangeCode("http://127.0.0.1:9", "ABC", "tab")
    }
}
