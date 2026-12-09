package dev.qjoly.hooked.data

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

// The pre-release the service relays (`GET /api/updates`, docs/updates.md) and the rule that says
// whether this build is behind it. Pure: the app's own version is a parameter.

/** The key of the APK among the pre-release's assets. */
private const val ANDROID_ASSET = "android"

/** A build number below this is a development build: it says nothing about the build's age. */
const val DEV_BUILD_BELOW = 100L

/** Where a download may come from; the answer is relayed by the service, so it is not trusted. */
private const val DOWNLOAD_PREFIX = "https://github.com/"
private const val DOWNLOAD_PATH = "/releases/download/"

/** One file of the pre-release. */
data class UpdateAsset(val name: String, val url: String, val sha256: String?, val size: Long?) {
    companion object {
        /** Null without a URL: there is nothing to download. */
        fun of(j: JsonElement?): UpdateAsset? {
            val url = j["url"].text ?: return null
            return UpdateAsset(j["name"].text ?: url.substringAfterLast('/'), url, j["sha256"].text, j["size"].dbl?.toLong())
        }
    }
}

/** The build of the last merge to `main`. `build` is the commit count, `builtAt` Unix seconds. */
data class LatestBuild(
    val commit: String,
    val build: Long?,
    val builtAt: Long?,
    val date: String?,
    val releaseUrl: String?,
    val assets: Map<String, UpdateAsset>,
) {
    companion object {
        fun of(j: JsonElement?) = LatestBuild(
            commit = j["commit"].text.orEmpty(),
            build = j["build"].dbl?.toLong(),
            builtAt = j["builtAt"].dbl?.toLong(),
            date = j["date"].text,
            releaseUrl = j["releaseUrl"].text,
            assets = j["assets"].obj.orEmpty().mapNotNull { (key, v) -> UpdateAsset.of(v)?.let { key to it } }.toMap(),
        )
    }
}

/** The build the service itself runs; every field is null when it cannot tell. */
data class ServerBuild(val commit: String?, val build: Long?, val builtAt: Long?) {
    companion object {
        fun of(j: JsonElement?) = ServerBuild(j["commit"].text, j["build"].dbl?.toLong(), j["builtAt"].dbl?.toLong())
    }
}

/**
 * One kept build of `releases`, which the user may pick instead of the latest. `apk` is null when the
 * build holds no Android asset, or one whose URL is not a GitHub release download.
 */
data class ReleaseBuild(
    val tag: String,
    val build: Long,
    val commit: String,
    val builtAt: Long,
    val date: String?,
    val releaseUrl: String?,
    val apk: UpdateAsset?,
) {
    companion object {
        /** Null for an entry without a tag, a build number, a commit or a build time: it cannot be told apart. */
        fun of(j: JsonElement?): ReleaseBuild? {
            val tag = j["tag"].text ?: return null
            val build = j["build"].dbl?.toLong() ?: return null
            val commit = j["commit"].text ?: return null
            val builtAt = j["builtAt"].dbl?.toLong() ?: return null
            val apk = UpdateAsset.of(j["assets"][ANDROID_ASSET])?.takeIf { isGithubDownload(it.url) }
            return ReleaseBuild(tag, build, commit, builtAt, j["date"].text, j["releaseUrl"].text, apk)
        }
    }
}

/** `{ latest, server, serverBehind, releases, checkedAt, error }`. `latest` is null when the service never reached GitHub. */
data class UpdatesAnswer(
    val latest: LatestBuild?,
    val server: ServerBuild?,
    val serverBehind: Boolean?,
    val checkedAt: Long?,
    val error: String?,
    val releases: List<ReleaseBuild> = emptyList(),
) {
    companion object {
        fun of(j: JsonElement?) = UpdatesAnswer(
            latest = j["latest"].obj?.let(LatestBuild::of),
            server = j["server"].obj?.let(ServerBuild::of),
            // Three states: the lenient `bool` read turns a missing value into false and loses "unknown".
            serverBehind = (j["serverBehind"] as? JsonPrimitive)?.booleanOrNull,
            checkedAt = j["checkedAt"].dbl?.toLong(),
            error = j["error"].text,
            // A missing, null or malformed list is an empty one, and a bad entry only loses itself.
            releases = j["releases"].arr.mapNotNull(ReleaseBuild::of),
        )
    }
}

/** What the app does with an answer: nothing, or offer the APK (with a warning when the service lags). */
sealed interface UpdateStatus {
    data object None : UpdateStatus

    data class Available(val latest: LatestBuild, val apk: UpdateAsset, val warning: String?) : UpdateStatus
}

/** A download is only ever fetched from a GitHub release; any other URL in the answer is refused. */
fun isGithubDownload(url: String): Boolean = url.startsWith(DOWNLOAD_PREFIX) && url.indexOf(DOWNLOAD_PATH, DOWNLOAD_PREFIX.length) > 0

/** The message shown next to an update when the service runs an older build than the app. */
fun serverBehindWarning(serverCommit: String?, latestCommit: String): String =
    "Your hooked service is behind this build (it runs ${serverCommit ?: "an unknown build"}, this build is $latestCommit). " +
        "The app may rely on features the service does not have yet: update the service first."

/** An update exists when the pre-release holds an APK and a higher build number than `ownBuild`. */
fun updateStatusOf(answer: UpdatesAnswer?, ownBuild: Long): UpdateStatus {
    if (answer == null) return UpdateStatus.None
    val latest = answer.latest ?: return UpdateStatus.None
    if (ownBuild < DEV_BUILD_BELOW) return UpdateStatus.None
    val build = latest.build ?: return UpdateStatus.None
    if (build <= ownBuild) return UpdateStatus.None
    val apk = latest.assets[ANDROID_ASSET]?.takeIf { isGithubDownload(it.url) } ?: return UpdateStatus.None
    val warning = if (answer.serverBehind == true) serverBehindWarning(answer.server?.commit, latest.commit) else null
    return UpdateStatus.Available(latest, apk, warning)
}

/** "76aa759 · 2026-11-30 · build 1234", whatever of it is known; "—" when none is. */
fun latestLabel(latest: LatestBuild?): String {
    if (latest == null) return "—"
    return listOfNotNull(latest.commit.ifEmpty { null }, latest.date, latest.build?.let { "build $it" })
        .joinToString(" · ").ifEmpty { "—" }
}

/** "2.0 · build 1286": the app's own version, as the system reports it. */
fun ownVersionLabel(name: String, build: Long): String =
    listOfNotNull(name.ifEmpty { null }, if (build > 0) "build $build" else null).joinToString(" · ").ifEmpty { "unknown" }

/** The line under "Latest build" in Settings: why there is, or is not, an update. */
fun updatesHint(answer: UpdatesAnswer?, status: UpdateStatus, ownBuild: Long, failure: String?): String {
    if (failure != null) return "The service did not answer: $failure"
    if (answer == null) return "Not checked yet."
    val latest = answer.latest ?: return "The service has not reached GitHub yet" + (answer.error?.let { ": $it" } ?: "") + "."
    // After a failed refresh the service keeps its last good answer and sets `error`.
    val stale = answer.error?.let { " The last refresh failed ($it), so this is the previous answer." }.orEmpty()
    val apk = latest.assets[ANDROID_ASSET]
    val verdict = when {
        status is UpdateStatus.Available -> "A newer build than this one."
        ownBuild < DEV_BUILD_BELOW -> "A development build is never offered an update."
        apk == null -> "This pre-release holds no Android build."
        !isGithubDownload(apk.url) -> "The Android download is not a GitHub release link, so it is refused."
        else -> "This build is up to date."
    }
    return verdict + stale
}

/** Where a kept build stands against the installed app. Android only installs a higher `versionCode`. */
enum class BuildRelation(val label: String) {
    NEWER("Newer"),
    CURRENT("This build"),

    /** Cannot go over the installed app: it has to be uninstalled first. */
    OLDER("Older"),
}

const val OLDER_BUILD_NOTE = "Android only installs a build with a higher version code: uninstall hooked first (its data goes with it)."

/** How many kept builds Settings lists. */
const val MAX_BUILD_ROWS = 20

/** A development build has no place in the line, so it has no relation: every build is just listed. */
fun buildRelation(build: Long, ownBuild: Long): BuildRelation? = when {
    ownBuild < DEV_BUILD_BELOW -> null
    build > ownBuild -> BuildRelation.NEWER
    build == ownBuild -> BuildRelation.CURRENT
    else -> BuildRelation.OLDER
}

/** The same commit, whether one side gives it short or in full. */
private fun sameCommit(a: String, b: String) = a.startsWith(b) || b.startsWith(a)

/** The update warning for a chosen build: it was made after the service's own build, from another commit. Unknown means none. */
fun releaseWarning(release: ReleaseBuild, server: ServerBuild?): String? {
    if (server == null) return null
    val commit = server.commit ?: return null
    val builtAt = server.builtAt ?: return null
    return if (release.builtAt > builtAt && !sameCommit(release.commit, commit)) serverBehindWarning(commit, release.commit) else null
}

/** A row of "Other builds": a kept build with an APK, how it stands against this app, and what to tell the user. */
data class BuildRow(
    val release: ReleaseBuild,
    val apk: UpdateAsset,
    val relation: BuildRelation?,
    /** Under an older build: it has to be uninstalled first. */
    val note: String?,
    val warning: String?,
)

/** The kept builds that have an Android asset, in the order the service gave them (newest first), at most `limit`. */
fun buildRows(answer: UpdatesAnswer?, ownBuild: Long, limit: Int = MAX_BUILD_ROWS): List<BuildRow> {
    if (answer == null) return emptyList()
    return answer.releases.mapNotNull { r ->
        val apk = r.apk ?: return@mapNotNull null
        val relation = buildRelation(r.build, ownBuild)
        BuildRow(r, apk, relation, if (relation == BuildRelation.OLDER) OLDER_BUILD_NOTE else null, releaseWarning(r, answer.server))
    }.take(limit)
}

/** "build 1234 · 2026-11-30 · 76aa759". */
fun buildRowLabel(release: ReleaseBuild): String = listOfNotNull("build ${release.build}", release.date, release.commit).joinToString(" · ")
