package dev.qjoly.hooked.data

// The endpoint behind the update offer. The app asks its own service, never GitHub's API.

/** The latest pre-release and the build the service runs; `refresh` makes the service fetch GitHub now instead of answering from its hourly cache. */
suspend fun HookedClient.updatesInfo(refresh: Boolean): UpdatesAnswer =
    UpdatesAnswer.of(get("api/updates", if (refresh) mapOf("refresh" to "1") else emptyMap(), 30_000))
