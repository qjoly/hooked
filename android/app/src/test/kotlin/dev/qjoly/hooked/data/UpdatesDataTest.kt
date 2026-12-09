package dev.qjoly.hooked.data

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdatesDataTest {
    private val apk = "https://github.com/qjoly/hooked/releases/download/edge/hooked-android.apk"

    private fun answer(
        build: Int? = 1234,
        assets: String = """{"android":{"name":"hooked-android.apk","url":"$apk","sha256":"ab","size":12}}""",
        serverBehind: String = "true",
    ) = UpdatesAnswer.of(
        Json.parseToJsonElement(
            """
            {
              "latest": {
                "commit": "76aa759", "build": ${build ?: "null"}, "builtAt": 1764530000, "date": "2026-11-30",
                "releaseUrl": "https://github.com/qjoly/hooked/releases/tag/edge", "assets": $assets
              },
              "server": { "commit": "70aa759", "builtAt": 1764500000, "build": 1200 },
              "serverBehind": $serverBehind,
              "checkedAt": 1764530100,
              "error": null
            }
            """,
        ),
    )

    @Test fun `the answer is read field by field`() {
        val a = answer()
        val latest = a.latest!!
        assertEquals("76aa759", latest.commit)
        assertEquals(1234L, latest.build)
        assertEquals(1764530000L, latest.builtAt)
        assertEquals("2026-11-30", latest.date)
        assertEquals("https://github.com/qjoly/hooked/releases/tag/edge", latest.releaseUrl)
        assertEquals(UpdateAsset("hooked-android.apk", apk, "ab", 12L), latest.assets["android"])
        assertEquals(ServerBuild("70aa759", 1200L, 1764500000L), a.server)
        assertEquals(true, a.serverBehind)
        assertEquals(1764530100L, a.checkedAt)
        assertNull(a.error)
    }

    @Test fun `missing and null fields never fail the read`() {
        val none = UpdatesAnswer.of(Json.parseToJsonElement("""{"latest":null,"server":null,"serverBehind":null,"error":"offline"}"""))
        assertNull(none.latest)
        assertNull(none.server)
        assertNull(none.serverBehind)
        assertEquals("offline", none.error)

        val empty = UpdatesAnswer.of(Json.parseToJsonElement("{}"))
        assertNull(empty.latest)
        assertNull(empty.serverBehind)
        assertNull(empty.error)
        assertNull(UpdatesAnswer.of(null).latest)

        val bare = UpdatesAnswer.of(Json.parseToJsonElement("""{"latest":{"assets":{"android":{},"ios":{"url":"https://x/y.ipa"}}},"server":{}}"""))
        assertEquals("", bare.latest!!.commit)
        assertNull(bare.latest!!.build)
        assertEquals(setOf("ios"), bare.latest!!.assets.keys)
        assertEquals("y.ipa", bare.latest!!.assets["ios"]!!.name)
        assertEquals(ServerBuild(null, null, null), bare.server)
    }

    @Test fun `a higher build with an APK is an update`() {
        val s = updateStatusOf(answer(build = 1234), 1200)
        assertTrue(s is UpdateStatus.Available)
        s as UpdateStatus.Available
        assertEquals(apk, s.apk.url)
        assertEquals("76aa759", s.latest.commit)
    }

    @Test fun `the same or a lower build is not`() {
        assertEquals(UpdateStatus.None, updateStatusOf(answer(build = 1234), 1234))
        assertEquals(UpdateStatus.None, updateStatusOf(answer(build = 1234), 1300))
        assertEquals(UpdateStatus.None, updateStatusOf(answer(build = null), 1200))
    }

    @Test fun `no answer, no latest or no APK is no update`() {
        assertEquals(UpdateStatus.None, updateStatusOf(null, 1200))
        assertEquals(UpdateStatus.None, updateStatusOf(UpdatesAnswer.of(Json.parseToJsonElement("""{"latest":null,"error":"x"}""")), 1200))
        assertEquals(UpdateStatus.None, updateStatusOf(answer(assets = "{}"), 1200))
        assertEquals(UpdateStatus.None, updateStatusOf(answer(assets = """{"ios":{"name":"a.ipa","url":"$apk"}}"""), 1200))
    }

    @Test fun `a development build never offers anything`() {
        assertEquals(UpdateStatus.None, updateStatusOf(answer(build = 5000), 2))
        assertEquals(UpdateStatus.None, updateStatusOf(answer(build = 5000), 99))
        assertEquals(UpdateStatus.None, updateStatusOf(answer(build = 5000), 0))
        assertTrue(updateStatusOf(answer(build = 5000), 100) is UpdateStatus.Available)
    }

    @Test fun `only a GitHub release download is accepted`() {
        assertTrue(isGithubDownload(apk))
        assertFalse(isGithubDownload("http://github.com/qjoly/hooked/releases/download/edge/a.apk"))
        assertFalse(isGithubDownload("https://github.com.evil.example/qjoly/hooked/releases/download/edge/a.apk"))
        assertFalse(isGithubDownload("https://evil.example/https://github.com/qjoly/hooked/releases/download/edge/a.apk"))
        assertFalse(isGithubDownload("https://github.com/qjoly/hooked/releases/tag/edge"))
        assertFalse(isGithubDownload("https://objects.githubusercontent.com/releases/download/a.apk"))
        assertFalse(isGithubDownload(""))

        val bad = """{"android":{"name":"a.apk","url":"https://evil.example/releases/download/edge/a.apk"}}"""
        assertEquals(UpdateStatus.None, updateStatusOf(answer(assets = bad), 1200))
    }

    @Test fun `a service that lags behind adds the warning but keeps the offer`() {
        val s = updateStatusOf(answer(serverBehind = "true"), 1200) as UpdateStatus.Available
        assertEquals(
            "Your hooked service is behind this build (it runs 70aa759, this build is 76aa759). " +
                "The app may rely on features the service does not have yet: update the service first.",
            s.warning,
        )
        assertEquals(apk, s.apk.url)
    }

    @Test fun `no warning unless the service is known to be behind`() {
        assertNull((updateStatusOf(answer(serverBehind = "false"), 1200) as UpdateStatus.Available).warning)
        assertNull((updateStatusOf(answer(serverBehind = "null"), 1200) as UpdateStatus.Available).warning)
    }

    @Test fun `the warning copes with a server that did not say its commit`() {
        val a = UpdatesAnswer.of(
            Json.parseToJsonElement(
                """{"latest":{"commit":"76aa759","build":1234,"assets":{"android":{"url":"$apk"}}},"server":null,"serverBehind":true}""",
            ),
        )
        val s = updateStatusOf(a, 1200) as UpdateStatus.Available
        assertTrue(s.warning!!.startsWith("Your hooked service is behind this build (it runs an unknown build, this build is 76aa759)."))
    }

    @Test fun `builds read as labels`() {
        assertEquals("76aa759 · 2026-11-30 · build 1234", latestLabel(answer().latest))
        assertEquals("76aa759", latestLabel(LatestBuild("76aa759", null, null, null, null, emptyMap())))
        assertEquals("—", latestLabel(LatestBuild("", null, null, null, null, emptyMap())))
        assertEquals("—", latestLabel(null))
        assertEquals("2.0 · build 1286", ownVersionLabel("2.0", 1286))
        assertEquals("build 7", ownVersionLabel("", 7))
        assertEquals("unknown", ownVersionLabel("", 0))
    }

    @Test fun `the settings hint says why there is no update`() {
        val a = answer(build = 1234)
        fun hint(own: Long, ans: UpdatesAnswer?, failure: String? = null) = updatesHint(ans, updateStatusOf(ans, own), own, failure)
        assertEquals("A newer build than this one.", hint(1200, a))
        assertEquals("This build is up to date.", hint(1234, a))
        assertEquals("A development build is never offered an update.", hint(2, a))
        assertEquals("This pre-release holds no Android build.", hint(1200, answer(assets = "{}")))
        assertEquals("Not checked yet.", hint(1200, null))
        assertEquals("The service did not answer: Server error (404)", hint(1200, a, failure = "Server error (404)"))
        assertEquals(
            "The service has not reached GitHub yet: offline.",
            hint(1200, UpdatesAnswer.of(Json.parseToJsonElement("""{"latest":null,"error":"offline"}"""))),
        )
        val stale = UpdatesAnswer.of(Json.parseToJsonElement("""{"latest":{"commit":"a","build":50,"assets":{}},"error":"rate limited"}"""))
        assertTrue(hint(1200, stale).endsWith("The last refresh failed (rate limited), so this is the previous answer."))
    }
}
