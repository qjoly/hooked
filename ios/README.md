# hooked for iOS

A native SwiftUI remote for hooked: list sessions, read conversations, reply, answer questions, permissions and plans, switch mode or model, launch new sessions.

## Build

Requires Xcode and [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`).

```sh
cd ios
xcodegen generate
open Hooked.xcodeproj
```

The `.xcodeproj` is generated, not committed: rerun `xcodegen generate` after pulling.

## Run on your iPhone (free Apple ID)

1. Xcode → Settings → Accounts: add your Apple ID (a free personal team is enough).
2. Select the **Hooked** target → Signing & Capabilities → Team: your personal team. If the bundle id `dev.qjoly.hooked.ios` is taken, change it to something unique.
3. Plug in the phone, enable Developer Mode (Settings → Privacy & Security), pick it as the run destination and press Run.
4. First launch: trust the developer profile in Settings → General → VPN & Device Management.

A free team signs the app for **7 days**. After that it won't open: plug the phone in and press Run again to re-sign, or let [ios-keepalive](https://tangled.org/une-tasse-de.cafe/ios-keepalive) rebuild and reinstall it in the background. No push notifications with a free team.

## Pair

The phone needs to reach the hooked machine (same LAN, or WireGuard) and hooked must listen on it (`HOST=0.0.0.0`). In the app, enter host and port (4123), then tap **Test & Save**.

Or open a pairing link on the phone, which fills and saves everything:

```
hooked://connect?host=192.168.1.20&port=4123
```

Add `&https=1` if hooked sits behind TLS. Plain HTTP is allowed on purpose (LAN / WireGuard, personal app).

With access control on (`auth: login|tokens`), the link carries a credential, from that hooked's Settings → Access:

```
hooked://connect?host=192.168.1.20&port=4123&code=ABCD-EFGH   # one-time code, single use, 15 minutes
hooked://connect?host=192.168.1.20&port=4123&token=hkd_…      # device token
```

A code is traded at `POST /api/auth/pair` for a device token named after the phone. The token, from a link or typed in Connection → Device token (the link can also be pasted there), is kept in the Keychain (this device only, one per saved server; a link updates the server at its address) and sent as `Authorization: Bearer …` on every request and event stream. A 401 says where to enter it; a hooked too old to know codes (404) asks to update it or to enter a token instead.

On a multi-machine hub, sessions of another machine show its badge, and New session offers a machine picker (Local + the online machines) that launches through `/n/<node>/api/launch`.

## Updates

Every merge to `main` publishes a pre-release with an unsigned IPA (see `docs/updates.md`). The app asks its hooked service about it a few seconds after launch, every 6 hours while it is open, and from **Settings → Updates → Check now**. When the pre-release carries a newer iOS build than the one installed, a green dot appears on the top-left button of the sessions list, and the Updates section shows this build, the latest one and a link to the release page. A build run from Xcode (build number 1) never offers anything.

The app cannot install the update: the IPA is unsigned, so it has to be signed again by the tool the app was installed with (AltStore, SideStore, Sideloadly, ios-keepalive). If the service runs an older build than the update, Settings also says to update the service first.

**Other builds** (Settings → Updates) lists the last 20 kept builds that have an IPA, each marked Newer, This build or Older, with a link to its release page: use it to go back to an older build or to pick a newer one by hand. Its IPA is signed again like any other.
