package dev.qjoly.hooked.data

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BuildChoiceTest {
    private fun url(tag: String) = "https://github.com/qjoly/hooked/releases/download/$tag/hooked-android.apk"

    private fun release(
        build: Long,
        commit: String = "c$build",
        builtAt: Long = 1764000000L + build,
        assets: String = """{"android":{"name":"hooked-android.apk","url":"${url("build-$build")}"}}""",
    ) = """{"tag":"build-$build","build":$build,"commit":"$commit","builtAt":$builtAt,"date":"2026-11-30","assets":$assets}"""

    private fun answer(releases: String, server: String = "null") =
        UpdatesAnswer.of(Json.parseToJsonElement("""{"latest":null,"server":$server,"releases":$releases}"""))

    @Test fun `the releases are read in the order given`() {
        val a = answer("[${release(1300)},${release(1200)}]")
        assertEquals(listOf(1300L, 1200L), a.releases.map { it.build })
        val first = a.releases.first()
        assertEquals("build-1300", first.tag)
        assertEquals("c1300", first.commit)
        assertEquals(1764001300L, first.builtAt)
        assertEquals("2026-11-30", first.date)
        assertEquals(url("build-1300"), first.apk!!.url)
    }

    @Test fun `a missing, null or malformed list is empty`() {
        assertEquals(emptyList<ReleaseBuild>(), UpdatesAnswer.of(Json.parseToJsonElement("{}")).releases)
        assertEquals(emptyList<ReleaseBuild>(), UpdatesAnswer.of(Json.parseToJsonElement("""{"releases":null}""")).releases)
        assertEquals(emptyList<ReleaseBuild>(), UpdatesAnswer.of(Json.parseToJsonElement("""{"releases":"nope"}""")).releases)
        assertEquals(emptyList<ReleaseBuild>(), UpdatesAnswer.of(Json.parseToJsonElement("""{"releases":{"tag":"x"}}""")).releases)
        assertEquals(emptyList<ReleaseBuild>(), UpdatesAnswer.of(null).releases)
    }

    @Test fun `an entry that cannot be told apart is skipped, the others stay`() {
        val parts = listOf(
            """{"build":1,"commit":"a","builtAt":1}""",
            """{"tag":"t","commit":"a","builtAt":1}""",
            """{"tag":"t","build":1,"builtAt":1}""",
            """{"tag":"t","build":1,"commit":"a"}""",
            "42",
            "null",
            "\"text\"",
            release(1500),
        )
        val a = answer("[${parts.joinToString(",")}]")
        assertEquals(listOf(1500L), a.releases.map { it.build })
    }

    @Test fun `an APK is kept only from a GitHub release download`() {
        val evil = """{"android":{"url":"https://evil.example/releases/download/x/a.apk"}}"""
        val ios = """{"ios":{"url":"${url("build-9")}"}}"""
        val a = answer("[${release(1, assets = evil)},${release(2, assets = ios)},${release(3, assets = "{}")},${release(4)}]")
        assertEquals(listOf(1L, 2L, 3L, 4L), a.releases.map { it.build })
        assertNull(a.releases[0].apk)
        assertNull(a.releases[1].apk)
        assertNull(a.releases[2].apk)
        assertNotNull(a.releases[3].apk)
    }

    @Test fun `a build stands against the installed one by its version code`() {
        assertEquals(BuildRelation.NEWER, buildRelation(1300, 1200))
        assertEquals(BuildRelation.CURRENT, buildRelation(1200, 1200))
        assertEquals(BuildRelation.OLDER, buildRelation(1100, 1200))
    }

    @Test fun `a development build has no relation to any build`() {
        assertNull(buildRelation(1300, 2))
        assertNull(buildRelation(2, 2))
        assertNull(buildRelation(1300, 99))
        assertNull(buildRelation(1300, 0))
        assertEquals(BuildRelation.CURRENT, buildRelation(100, 100))
    }

    @Test fun `only builds with an APK are listed, an older one carries the uninstall note`() {
        val a = answer("[${release(1300)},${release(1250, assets = "{}")},${release(1200)},${release(1100)}]")
        val rows = buildRows(a, 1200)
        assertEquals(listOf(1300L, 1200L, 1100L), rows.map { it.release.build })
        assertEquals(listOf(BuildRelation.NEWER, BuildRelation.CURRENT, BuildRelation.OLDER), rows.map { it.relation })
        assertEquals(listOf(null, null, OLDER_BUILD_NOTE), rows.map { it.note })
        assertEquals(url("build-1100"), rows.last().apk.url)
        assertEquals(
            "Android only installs a build with a higher version code: uninstall hooked first (its data goes with it).",
            OLDER_BUILD_NOTE,
        )
    }

    @Test fun `a development build lists every build without a label or a note`() {
        val rows = buildRows(answer("[${release(1300)},${release(1100)}]"), 2)
        assertEquals(2, rows.size)
        assertTrue(rows.all { it.relation == null && it.note == null })
    }

    @Test fun `the list stops at the newest twenty`() {
        val many = (1..25).joinToString(",") { release(2000L - it) }
        val rows = buildRows(answer("[$many]"), 1000)
        assertEquals(MAX_BUILD_ROWS, rows.size)
        assertEquals(1999L, rows.first().release.build)
        assertEquals(1980L, rows.last().release.build)
        assertEquals(3, buildRows(answer("[$many]"), 1000, limit = 3).size)
    }

    @Test fun `no answer lists nothing`() {
        assertEquals(emptyList<BuildRow>(), buildRows(null, 1200))
        assertEquals(emptyList<BuildRow>(), buildRows(answer("[]"), 1200))
    }

    @Test fun `a build made after the service gets the update warning`() {
        val server = """{"commit":"70aa759","builtAt":1764000500,"build":1200}"""
        val a = answer("[${release(1300, commit = "76aa759")},${release(400, commit = "11aa759")}]", server)
        val rows = buildRows(a, 1200)
        assertEquals(
            "Your hooked service is behind this build (it runs 70aa759, this build is 76aa759). " +
                "The app may rely on features the service does not have yet: update the service first.",
            rows[0].warning,
        )
        // Built before the service's own build: nothing to warn about.
        assertNull(rows[1].warning)
    }

    @Test fun `the same commit is never ahead of the service`() {
        val server = """{"commit":"76aa759","builtAt":1764000500}"""
        assertNull(buildRows(answer("[${release(1300, commit = "76aa759")}]", server), 1200)[0].warning)
        // The service may give its commit in full.
        val full = """{"commit":"76aa7590000000000000000000000000000000ff","builtAt":1764000500}"""
        assertNull(buildRows(answer("[${release(1300, commit = "76aa759")}]", full), 1200)[0].warning)
    }

    @Test fun `an unknown service build means no warning`() {
        val r = answer("[${release(1300)}]").releases.first()
        assertNull(releaseWarning(r, null))
        assertNull(releaseWarning(r, ServerBuild(null, 1200L, 1764000500L)))
        assertNull(releaseWarning(r, ServerBuild("70aa759", 1200L, null)))
        assertNull(buildRows(answer("[${release(1300)}]", """{"commit":"70aa759"}"""), 1200)[0].warning)
        assertNull(buildRows(answer("[${release(1300)}]"), 1200)[0].warning)
    }

    @Test fun `a row reads build, date and commit`() {
        assertEquals("build 1300 · 2026-11-30 · c1300", buildRowLabel(answer("[${release(1300)}]").releases.first()))
        val bare = ReleaseBuild("t", 7L, "abc1234", 1L, null, null, null)
        assertEquals("build 7 · abc1234", buildRowLabel(bare))
    }

    @Test fun `the labels are the ones the list shows`() {
        assertEquals("Newer", BuildRelation.NEWER.label)
        assertEquals("This build", BuildRelation.CURRENT.label)
        assertEquals("Older", BuildRelation.OLDER.label)
    }
}
