# hooked for Android tablets

A native Jetpack Compose client for hooked, ported from `desktop`: same design system (six
colour schemes, light/dark, round or square corners, Inter and JetBrains Mono, Lucide icons) and
the same screens. It talks to the hooked service over the HTTP API and event streams the web
dashboard uses.

## What is there

- **Shell**: rune's top bar (tabs, search palette ⌘K, 5H / 7D / Fable gauges, incognito, account,
  trash, theme), the sidebar (by status, flat or by project; pins, renames, tags, snooze, groups,
  drag and drop to group) and the Deck (decisions, quick reply, fleet wheel, cards or table).
- **Session**: header with CTX gauge and prompt-cache state, group tabs, the Converse, Review, MCP
  and Trace lenses, the context dock (tasks, changes, agents, sub-sessions, background jobs, PRs
  with checks and diffs, screenshots, workflows), split panes and a real terminal drawer.
- **Pages**: Stats, Digest, Memory, Cron, GitHub, Skills, Prompts, Settings and New session.
- **Grafana query window**, opened from a query tool or `show_query`.
- **Background notifications**: a foreground service follows `/api/stream` and notifies when a
  session starts waiting on you. On by default, off in Settings.
- **Updates**: the app asks its hooked service about the latest build of the rolling `edge`
  pre-release a few seconds after it connects, every 6 hours, and on "Check now" in Settings. When
  that build is newer than this one (the APK's `versionCode` is the commit count), a chip appears in
  the top bar and the Updates card offers "Download update": the browser fetches the APK from
  GitHub and the system installer takes over. A service that runs an older build than the app gets
  a warning next to the offer. A development build (`versionCode` below 100) is never offered one.
  "Other builds" lists the kept builds (newest 20) and opens the chosen APK's link; Android only
  installs a higher `versionCode`, so an older build needs hooked uninstalled first, and the list says so.
- **Pairing**: host, port and HTTPS, or `hooked://connect?host=192.168.1.20&port=4123` (add
  `&https=1` behind TLS).

Hover-only controls of rune are always visible or behind a long press.

## Build

Needs the Android SDK (`ANDROID_HOME`); mise pulls Java for this task only. From the repo root:

```sh
mise run android
```

That builds a release APK signed with the debug key, installs it on the device adb sees (USB, or
`adb connect <ip>:<port>` for wireless debugging) and starts it. Unit tests:
`cd android && ./gradlew test`.

The terminal uses Termux's `terminal-emulator` (Apache-2.0, from JitPack) for parsing; drawing is
in Compose.

## Pair

The tablet has to reach the machine (same LAN, WireGuard or Tailscale), and hooked has to listen on
it: `HOST=0.0.0.0` when installing the service. Plain HTTP is allowed on purpose, as on iOS.
