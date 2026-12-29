# Fork changes

Upstream: [pingdotgg/t3code](https://github.com/pingdotgg/t3code).

This is the fork's delta from upstream and a reference for rebases. It describes
the resulting behavior and why the changes exist; it is not an implementation
plan. File links name the current integration points and may move upstream.

## Nix flake

- Adds a pinned Nix flake building this fork's desktop app and server CLI.
- Exposes `packages.<system>.t3` for the CLI/server and bundled web UI without
  Electron, and `t3code-desktop` (also `t3code` and `default`) for the desktop
  with its required server and CLI. Use `nix run` for desktop or `nix run .#t3`
  for the CLI.
- Supports x86_64 and aarch64 Linux and macOS through the nixpkgs packaging recipe.

To install from NixOS or Home Manager, add the input:

```nix
inputs.t3code.url = "github:jardarton/t3code";
inputs.t3code.inputs.nixpkgs.follows = "nixpkgs";
```

Then add `inputs.t3code.packages.${pkgs.stdenv.hostPlatform.system}.default`
to `environment.systemPackages` or `home.packages`. Replace `default` with `t3`
for CLI-only installation; the default desktop package already includes both
commands, so there is no need to install both packages. Provider CLIs can be
configured with the package's `override` options or installed separately.

On Linux, the desktop requires an unlocked Secret Service keyring to save server
credentials. The package includes the runtime libraries for `node-pty` and
Electron's libsecret backend; it does not fall back to plaintext storage.
NixOS users can install the desktop and enable GNOME Keyring together:

```nix
imports = [ inputs.t3code.nixosModules.desktop ];
programs.t3code-desktop.enable = true;
```

If installing only via Home Manager, enable `services.gnome.gnome-keyring.enable`
in your NixOS configuration (or provide another compatible Secret Service).
Log out and back in after enabling it. Custom login managers such as greetd may
also require `security.pam.services.greetd.enableGnomeKeyring = true`; automatic
unlocking needs a password login and a matching keyring password. For autologin,
unlock the keyring manually using Seahorse before adding a server.

The packaging lives in [flake.nix](flake.nix), [nix/package.nix](nix/package.nix),
[nix/nixos-module.nix](nix/nixos-module.nix), and [flake.lock](flake.lock).

## New projects use the configured folder

- **New project** creates its folder in **Settings → Threads → Add project starts in**
  (`addProjectBaseDirectory`). Upstream always uses `~/.t3/projects`, which
  remains the fallback when the setting is empty, relative, or a filesystem root.
- Clones started from a prompt link use the same folder.
- The server resolves the folder and sends it as `newProjectsRoot`, so unmodified
  clients show the right path. Changing the setting resends the config snapshot
  to connected clients.
- With a custom folder, a project's first thread follows the default workspace
  mode. Upstream forces "local" for threadless projects directly inside the new
  projects folder, which would also catch existing repositories in a folder such
  as `~/repos`. This part runs in the client, so upstream clients keep forcing it.

The changes live in
[ManagedProjectFolders.ts](apps/server/src/project/ManagedProjectFolders.ts),
[ws.ts](apps/server/src/ws.ts), and
[projectSettings.ts](packages/shared/src/projectSettings.ts).

## Projects without T3 Code's instructions and tools

- `agentToolset: "minimal"` in a project's `projectSettingsOverrides` entry is for
  projects that use this server as an agent backend and are not about code. Absent
  or `"full"` is upstream's behavior.
- Minimal sessions get none of T3 Code's guidance on delegation, threads, worktrees,
  pull requests, browser or devices. Claude keeps three short notes on background
  work and `send_to_user`; Codex gets nothing.
- They can list and call only `MINIMAL_TOOLS`. Every other T3 tool answers as if it
  did not exist. The project's own MCP servers are unaffected.
- Set it with `server.updateSettings`; there is no switch in the clients. It applies
  when a thread's agent session next opens.
- Only Claude and Codex are supported. Other providers get the short tool list but
  still receive the full instructions, so leave their projects on `"full"`.

The setting becomes a `minimal-tools` MCP capability in
[ProviderSessionManager.ts](apps/server/src/orchestration-v2/ProviderSessionManager.ts),
which everything else reads. [McpHttpServer.ts](apps/server/src/mcp/McpHttpServer.ts)
filters tools in `layerDeferredListing`, from the list in
[McpToolExposure.ts](apps/server/src/mcp/McpToolExposure.ts). The Claude adapter
replaces the finished system prompt instead of branching inside it, and Codex skips
its T3 context, so upstream can reword its instructions without conflicts. When
rebasing, check whether new instructions are added outside those two places.

## Direct iPhone notifications

Each paired server sends ordinary alerts directly to Apple over outbound HTTPS
(HTTP/2). No T3 Connect, Clerk login, public callback or separate relay is needed.
The App Store binary cannot use this path. It requires a custom signed iOS app.

1. Use a paid Apple Developer team. Register a unique app ID with Push Notifications,
   the `.widgets` and `.sharing` extension IDs and `group.<bundle-id>` App Group.
   Create an APNs signing key for the target environment. Keep its `.p8` file only
   on trusted servers, readable by the service user, outside Git and the Nix store.
2. Update the fork package on **each** host and restart its T3 server with these
   environment variables (examples; omitting the bundle ID disables direct push):

   ```sh
   T3CODE_APNS_BUNDLE_ID=org.example.t3fork
   T3CODE_APNS_ENVIRONMENT=sandbox
   T3CODE_APNS_TEAM_ID=YOURTEAMID
   T3CODE_APNS_KEY_ID=YOURKEYID
   T3CODE_APNS_KEY_FILE=/run/secrets/t3-apns.p8
   ```

3. On the Mac, set `T3CODE_IOS_BUNDLE_ID` and `T3CODE_IOS_TEAM_ID` to the same
   bundle and team IDs, plus `T3CODE_APNS_ENVIRONMENT`. Leave Personal Team mode
   off. Regenerate the native project in `apps/mobile`, sign all targets and install
   on the iPhone. Match the **signed** `aps-environment`: development uses `sandbox`,
   distribution (including TestFlight) uses `production`, regardless of JS variant.
   Custom builds disable upstream OTA updates. For Nitro, change the iOS targets'
   bundle IDs, team, App Group and entitlements in Xcode; non-stock iOS bundle IDs
   select direct registration there.
4. Pair with each host and enable **Settings → Notifications → Device Notifications**.
   The app shares its APNs token with enabled, authorized servers advertising the
   matching bundle ID. Test by locking the phone and finishing a turn on each host;
   tapping the alert should open the originating thread. Disable notifications in
   iOS and reopen the app to unregister, or revoke that session on the server.

Alerts cover approvals, questions, failures and optionally completed turns, titled
with the thread. Delivery is best effort without offline queuing. The switch shows
registration with at least one server, not proof of Apple delivery.

Rebase points: [DirectPush.ts](apps/server/src/relay/DirectPush.ts) subscribes to
MilestoneHub and checks session access in SQLite. Preserve its [server layer](apps/server/src/server.ts),
[WS handler](apps/server/src/ws.ts), `serverRegisterDirectPush` contract and scope mappings,
the [shared coordinator](packages/client-runtime/src/state/directPush.ts),
[Expo signing config](apps/mobile/app.config.ts), and the startup, settings and
relay guards in [mobile](apps/mobile/src/features/agent-awareness/directPush.ts)
and [Nitro](apps/mobile-nitro/src/features/notifications/directPush.ts).

### Live Activities

- The Expo app shows one card per server on the lock screen and in the Dynamic Island,
  since no relay merges them. It uses upstream's `AgentActivity` view.
- iOS lets only an open app start a card: it starts when a message is sent, or when the
  app opens while something is working. The server then updates it, sends it again every
  10 minutes, and ends it when nothing is working. It reads "Out of date" after an hour
  without an update.
- Thread and project titles pass through Apple, as they do with T3 Connect.
- **Settings → Notifications → Live Activity Updates** turns it off. The Agent Activity
  home screen widget and Nitro are not covered.

Rebase points: [DirectLiveActivity.ts](apps/server/src/relay/DirectLiveActivity.ts) reads
`getAgentAwarenessSnapshot` and `projectThreadAwarenessV2`, and its payload must keep
matching the relay's [ApnsClient.ts](infra/relay/src/agentActivity/ApnsClient.ts) and the
view's props. It is called through `serverSyncLiveActivity`. The app side is
[directLiveActivity.ts](apps/mobile/src/features/agent-awareness/directLiveActivity.ts),
reached from `armAgentAwarenessLiveActivityForLocalWork` and [App.tsx](apps/mobile/src/App.tsx).

## The iOS app's own name and look

- With `T3CODE_IOS_BUNDLE_ID` set, the Expo app is called Trådvesenet, uses the
  `traadvesenet` link scheme and has its own icon, so it installs beside the
  official app. Without it, upstream's names and icons are unchanged. The Xcode
  project is named `Tradvesenet`. T3's splash screen is kept.
- The default dark palette of the mobile clients is Abyss. Buttons are stone and
  links smalt; ultraviolet is only for what is alive: working threads, focus and
  the terminal cursor. The light palette and the other themes are upstream's.
- Build and install from `apps/mobile`, with the three variables from step 3 above:

  ```sh
  export LANG=en_US.UTF-8 APP_VARIANT=production EXPO_NO_GIT_STATUS=1
  nix shell nixpkgs#cocoapods -c ./node_modules/.bin/expo prebuild --clean --platform ios
  nix shell nixpkgs#cocoapods -c xcodebuild -workspace ios/Tradvesenet.xcworkspace \
    -scheme Tradvesenet -configuration Release -destination 'generic/platform=iOS' \
    -derivedDataPath ios/build/device -allowProvisioningUpdates \
    DEVELOPMENT_TEAM="$T3CODE_IOS_TEAM_ID" build
  xcrun devicectl device install app --device <udid> \
    ios/build/device/Build/Products/Release-iphoneos/Tradvesenet.app
  ```

  The team is passed because Expo leaves it unset on the share extension. The first
  build needs an Apple ID signed in to Xcode: an App Store Connect key cannot create
  the App Group. If it reports "No Accounts", open Xcode's Accounts settings and retry.

Rebase points: the `variant` override in [app.config.ts](apps/mobile/app.config.ts),
[assets/fork](assets/fork), [abyssTheme.ts](packages/shared/src/abyssTheme.ts) and its
use in [mobileTheme.ts](packages/shared/src/mobileTheme.ts) and
[generate-uniwind-themes.mts](apps/mobile/scripts/generate-uniwind-themes.mts). On a
conflict in `generated-uniwind-*` or `clerk-theme.json`, take upstream's side and run
`vp run generate` in `apps/mobile`. A new color role upstream is a type error in
`abyssTheme.ts`.
