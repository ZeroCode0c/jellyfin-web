# Hybrid SyncPlay — specification (source of truth for all agents)

Fork of Jellyfin (`jellyfin/`, server, C#/.NET 11) and `jellyfin-web/` (web client), branch `hybrid-syncplay`,
plus a new `syncplay-mpv/` client. Classic SyncPlay must keep working unchanged.

Goals:
1. **Bring your own file**: each member plays its own local file (or streams from the server).
2. **Ephemeral guests**: people without an account join through an invite link.
3. **Elected leader**: the member that can best hold sync is the timing reference; the server arbitrates.
4. **Smart server**: adaptive tolerances, buffering policy that does not freeze the group for one follower.
5. **Clients**: browser (local file via blob URL, remux fallback) and mpv (`syncplay-mpv`).

Build env (server): `. <workspace>/env.sh` (a local helper that puts .NET 11 and ICU on the path) before any `dotnet` command (provides .NET 11 + ICU).
Web: Node 24, `npm` (tests: `npm test`, typecheck: `npx tsc --noEmit`, lint: `npx eslint <files>`).

---------------------------------------------------------------------------------------------------

## 1. Contracts already in place (do not change shapes without telling the coordinator)

Server (C#):
- `MediaBrowser.Model/SyncPlay/Hybrid/*.cs` — DTOs and enums: `GroupMode`, `MediaSourceKind`, `SyncClientKind`,
  `SourceMatchStatus`, `MemberMetrics`, `SourceDeclaration`, `LeaderHeartbeat`, `AlignmentSample`, `AlignmentResult`,
  `MemberSourceStatus`, `LeaderInfo`, `HybridMemberInfo`, `HybridGroupState`, `ContentDescriptor`,
  `InviteCreateRequest`, `InviteInfo`, `InviteRedeemRequest`, `InviteRedeemResult`,
  updates `SyncPlayLeaderChangedUpdate`, `SyncPlaySourceStatusUpdate`, `SyncPlayHybridStateUpdate`.
- Enum additions: `SendCommandType.Sync = 4`; `GroupUpdateType.LeaderChanged | SourceStatus | HybridState`;
  `PlaybackRequestType.ReportMetrics=17 | DeclareSource=18 | LeaderHeartbeat=19 | AlignmentSample=20 | SetManualOffset=21`.
- `GroupInfoDto.Mode` (init), `NewGroupRequest.Mode` (init), `NewGroupRequestDto.Mode`.
- `MediaBrowser.Controller/SyncPlay/PlaybackRequests/{ReportMetrics,DeclareSource,LeaderHeartbeat,AlignmentSample,SetManualOffset}GroupRequest.cs`
  with matching `IGroupState.HandleRequest` overloads; `AbstractGroupState` defaults log "unhandled".
- `MediaBrowser.Controller/SyncPlay/Hybrid/{IContentHashService,IAudioAlignmentService,ISyncPlayGuestRegistry}.cs`.
- `ISyncPlayManager`: `GetHybridState(session)`, `GetContentDescriptors(session)`, `IsSessionInGroup(session, groupId)`, `GroupExists(groupId)`.
- Stubs (to be replaced by their owners): `Emby.Server.Implementations/SyncPlay/{ContentHash/ContentHashService,Alignment/AudioAlignmentService,Guests/SyncPlayGuestRegistry}.cs`.
  All three are registered as singletons in `ApplicationHost.cs` (already done).

Client (TS): `jellyfin-web/src/plugins/syncPlay/shared/contracts.ts` — wire types, `Transport`, `SyncPlayer`,
`MediaLoader`, `HybridSessionOptions`, `HybridSyncSessionApi`. Everything under `shared/` is DOM-free and
must bundle for Node 24 with esbuild (only relative imports, no `@/` alias, no jellyfin-web imports).

Wire conventions: JSON PascalCase, enums as strings, `DateTime` as ISO-8601 UTC, positions in ticks
(10 000 ticks = 1 ms). Auth header for every call:
`Authorization: MediaBrowser Client="<client>", Device="<device>", DeviceId="<id>", Version="<ver>", Token="<token>"`.
WebSocket: `wss://<server>/socket?ApiKey=<token>&deviceId=<id>`; messages `{MessageType, MessageId, Data}`;
SyncPlay uses `SyncPlayCommand` (Data = SendCommand) and `SyncPlayGroupUpdate` (Data = GroupUpdate). Clients must
answer `KeepAlive`/`ForceKeepAlive` like the web client (send `{MessageType:"KeepAlive"}` every ForceKeepAlive/2 s).

## 2. HTTP API

Existing classic endpoints stay (`SyncPlay/New|Join|Leave|List|{id}|SetNewQueue|SetPlaylistItem|RemoveFromPlaylist|
MovePlaylistItem|Queue|Unpause|Pause|Stop|Seek|Buffering|Ready|SetIgnoreWait|NextItem|PreviousItem|SetRepeatMode|
SetShuffleMode|Ping`, `GetUtcTime`). `SyncPlay/New` accepts `Mode: "Classic"|"Hybrid"`.

New (owner of controller code: **server-guests**; logic behind `HandleRequest`: **server-core**):

| Method & path | Body → Response | Maps to |
|---|---|---|
| POST `SyncPlay/Hybrid/Metrics` | `MemberMetrics` → 204 | `ReportMetricsGroupRequest` |
| POST `SyncPlay/Hybrid/Source` | `SourceDeclaration` → 204 | `DeclareSourceGroupRequest` |
| POST `SyncPlay/Hybrid/LocalFile` | `LocalFileRequest` (hash, size, name, duration, `Replace`) → 204 | `UseLocalFileGroupRequest` |
| POST `SyncPlay/Hybrid/Heartbeat` | `LeaderHeartbeat` → 204 | `LeaderHeartbeatGroupRequest` |
| POST `SyncPlay/Hybrid/Alignment` | `AlignmentSample` → 204 (result arrives as `SourceStatus` update) | `AlignmentSampleGroupRequest` |
| POST `SyncPlay/Hybrid/ManualOffset` | `{ "OffsetTicks": long }` → 204 | `SetManualOffsetGroupRequest` |
| GET `SyncPlay/Hybrid/State` | → `HybridGroupState` (404 if not in group) | `ISyncPlayManager.GetHybridState` |
| GET `SyncPlay/Hybrid/Content` | → `ContentDescriptor[]` (404 if not in group) | `ISyncPlayManager.GetContentDescriptors` |
| POST `SyncPlay/Hybrid/DeviceToken` | → `HybridDeviceToken {AccessToken, DeviceId}` | non-guests; token bound to `<deviceId>-hybrid` (the WebSocket session follows the token's device, not the `deviceId` query parameter) |
| POST `SyncPlay/Invites` | `InviteCreateRequest` → `InviteInfo` | caller must be a non-guest member of a **Hybrid** group |
| GET `SyncPlay/Invites?groupId=` | → `InviteInfo[]` | members only |
| DELETE `SyncPlay/Invites/{token}` | → 204 | creator or admin |
| POST `SyncPlay/Invites/Redeem` | `InviteRedeemRequest` → `InviteRedeemResult` | **anonymous**; needs the `Authorization: MediaBrowser Client=…, Device=…, DeviceId=…, Version=…` header (no Token) |

After redeem the guest: opens the WebSocket with the token, `POST Sessions/Capabilities/Full` (optional),
then `POST SyncPlay/Join {GroupId}`.

## 3. Ephemeral guests (owner: **server-guests**)

- Redeem creates a real user: name `"{DisplayName}"` or `"{DisplayName} ({n})"` on collision, random 32-byte password,
  policy: `IsHidden=true`, `IsAdministrator=false`, `EnableAllFolders=false`, no folders, no channels, remote control/
  downloads/transcoding/live TV/content deletion disabled, `SyncPlayAccess=JoinGroups`, `EnableMediaPlayback=true`
  (needed by session code; there is nothing to play). Then authenticates it (normal session + access token for
  the guest's DeviceId).
- `SyncPlayGuestRegistry` persists `{userId, groupId, inviteToken, expiresAt, createdAt}` and invites
  `{token, groupId, createdBy, expiresAt, maxUses, uses}` to `<ConfigurationDirectory>/syncplay-guests.json`
  (write-through, atomic replace). Tokens: 32 random bytes, base64url.
- Guest restrictions (middleware/authorization filter): a guest may only call `SyncPlay/*` (except `New`, `List` returns
  only its allowed group, `Invites` create/list/delete forbidden), `GetUtcTime`, `System/Info/Public`, `System/Ping`,
  `Sessions/Capabilities*`, `Sessions/Logout`, `Users/Me`, and `/socket`. Anything else → 403.
  `SyncPlay/Join` for a guest is only allowed for `GetAllowedGroup(userId)`; joining a Classic group → 403.
- Cleanup `IScheduledTask` ("SyncPlay guest cleanup", every 15 min, also at startup): delete guests that expired,
  or whose group no longer exists for > 10 min (`ISyncPlayManager.GroupExists`), revoking their sessions/tokens.
  Remove expired invites.
- Library: guests never get library access. In Hybrid groups the server-core skips `HasAccessToPlayQueue` for guests;
  guests must declare a `Local` source; `Stream`/`Transcode` declarations from guests → `Incompatible`.

## 4. SPQH1 quick hash (server: **server-guests** `ContentHashService`; TS: **web-core** `shared/hash/spqh1.ts`; mpv reuses TS)

`h = fileSize` (uint64); add every little-endian uint64 word of the first `min(65536, size)` bytes and of the last
`min(65536, size)` bytes (regions may overlap for small files; a final partial word is zero-padded), wrapping mod 2^64.
Output 16 lowercase hex chars. Test vectors, file where byte `i = i % 251`:
- size 200000 → `e19d5212c9812cd6`
- size 100000 → `e59c5111c783a536`
- size 1000 → `080f0a0f16111b82`

Server caches per `(itemId, path, size, mtime)`; `TryGetQuickHash` never blocks (schedules computation).

## 5. SPFP1 audio features (TS: **web-media** `shared/alignment/spfp1.ts`; C#: **server-alignment**)

Input mono PCM float32 at **8000 Hz** (decoders: ffmpeg `-ac 1 -ar 8000 -f f32le`, browser resample).
Frames of 200 samples, hop 200 (25 ms ⇒ 40 frames/s), incomplete tail frame dropped.
`e[i] = log10(1e-9 + mean(x²))` over the frame; features `d[0] = 0`, `d[i] = e[i] − e[i−1]`.
Test vector: `x[n] = sin(2π·440·n/8000) · (0.5 + 0.5·sin(2π·0.5·n/8000))`, n < 16000 →
80 frames, first 6 `[0, 0.063031, 0.058239, 0.053757, 0.049544, 0.045565]`, `d[40] = -0.068184`,
`Σ|d| = 12.574281` (tolerance 1e-4).

Alignment (server): reference = library file decoded with the server's ffmpeg (`IMediaEncoder.EncoderPath`),
window centered at `expectedContent = localStart·1 + expectedOffset`, ±90 s plus sample length; cached per item/window.
For each candidate scale `s ∈ {1, 25/23.976, 23.976/25, 24/23.976, 23.976/24, 25/24, 24/25}` resample the sample
features in time by `s` (linear interpolation), compute normalized cross-correlation against the reference over all
lags, keep the best `(s, lag, ncc)`. Success if `ncc ≥ 0.5` and best peak ≥ 1.15 × best peak outside ±0.5 s of it.
Result mapping `contentTicks = localTicks·Scale + OffsetTicks`. Samples are 30 s (1200 features).

## 6. Group behaviour in Hybrid mode (owner: **server-core**)

Classic groups behave exactly as today. Hybrid groups (`Group.Mode == Hybrid`):

**Members** (`GroupMember` gains): `IsGuest`, `Metrics`, `MetricsAt`, `Source` (`MemberSourceStatus`),
`ManualOffsetTicks`, `LastHeartbeatAt`, `Score`, `ToleranceMs`.

**What the group watches** is never picked from a list. A group created while watching something in the web client
goes on with that item from that position (streaming, for whoever was watching). Otherwise the first local file a
member chooses (`LocalFile`, guests included) decides: the library item it is (same hash, or the only name match), or
the bare file under a made-up item id when the library does not have it. Later files change nothing unless a non-guest
sends `Replace`. A bare file cannot be streamed, and copies of it that differ align by manual offset only.

**Source matching** on `DeclareSource` (for the playing playlist item only; others are stored):
- `Stream`/`Transcode` from a non-guest with library access → `ExactMatch` (offset 0, scale 1).
- `Local`: QuickHash equals `IContentHashService.TryGetQuickHash(itemId)` → `ExactMatch`; else if
  `|DurationTicks − RunTimeTicks| ≤ max(2% of RunTime, 10 s)` or the 25/23.976-style scaled duration matches within
  1% → `NeedsAlignment` with `OffsetTicks = ManualOffsetTicks`; else `Incompatible`.
- Reply `SyncPlaySourceStatusUpdate` to that member; include it in `HybridState`.
- `SetManualOffset`: stores and, unless `Aligned`, applies to `OffsetTicks` and re-sends status.
- `AlignmentSample`: grab what is needed under the group lock, release it, call `IAudioAlignmentService.AlignAsync`
  on the thread pool (never under a lock), then re-enter through the manager (lock the group again), check the
  playing item is unchanged, set `Aligned` (or keep `NeedsAlignment`), send status. Rate-limit 1 in-flight per member.

**Metrics** every ~5 s → stored; score recomputed.

**Score** (eligible only if source status ∈ {ExactMatch, Aligned, NeedsAlignment}; NeedsAlignment gets −25):
```
score = 100 − 0.25·RttMs − 1.0·JitterMs − 8·BufferingEvents
      + {Local: 30, Stream: 15, Transcode: 0}[source]
      + {Mpv: 20, Browser: 0, Other: 5}[client]
      + 5·SupportsPlaybackRate + 5·PreciseSeek − 10·(OnBattery == true)
```
Members without metrics yet score with RttMs = DefaultPing, JitterMs = 50.

**Election** (evaluated on the existing 1 s timer and on join/leave/metrics/source changes):
- No leader / leader left / leader ineligible → pick the best eligible immediately (reason `initial`/`left`/`ineligible`).
- Failover: leader has not sent a heartbeat for 2.5 s while the group is Playing (`heartbeat-timeout`), or reports
  `IsPlaying=false` while the group is Playing for > 3 s (`stalled`).
- Hysteresis: switch to a candidate only if `candidate ≥ leader + max(10, 15% of leader)` continuously for 10 s
  (`better-candidate`).
- Each change increments `Epoch`, broadcasts `SyncPlayLeaderChangedUpdate` and a `HybridState` snapshot.

**Heartbeat**: accepted only from the leader with the current `Epoch` and the playing `PlaylistItemId`.
`When` is clamped to within `TimeSyncOffset` (2 s) of the server's now, otherwise replaced by now.
When the group is Playing and `IsPlaying`: set `PositionTicks = hb.PositionTicks`, `LastActivity = hb.When`, and send
`SendCommand(Sync)` (`PositionTicks`, `When = LastActivity`) to `AllExceptCurrentSession`. Heartbeats while
Paused/Waiting are ignored (except for liveness).

**Buffering policy**: a **follower** `Buffer` does not move the group to Waiting: mark it buffering; on its `Ready`, if
the group is Playing, send it the current reference as an `Unpause` command (`PositionTicks` extrapolated to a
`When` = now + 2·its RTT) so it seeks & resumes. A **leader** `Buffer` → Waiting as in classic, but with a 3 s
deadline after which the leader is demoted (`stalled`), a new leader is elected and the group resumes
(`ResumePlaying`). User pause/unpause/seek/next/previous/set queue use the classic flow; in Hybrid mode the group
wait timeout is 8 s instead of 30 s.

**Adaptive tolerances**: `ToleranceMs = clamp(150 + 2·JitterMs + 0.25·RttMs, 150, 1500)` per member, used instead of
`MaxPlaybackOffset` in the Ready "got lost" check for that member. Unpause start delay in Hybrid:
`max(DefaultPing, 1.2·p95(member RTTs) + 100)` ms.

**Access**: on join of a Hybrid group, guests skip `HasAccessToPlayQueue`; non-guests keep the check.
`SetNewQueue`/`Queue` from a guest → ignored (guests cannot browse anyway).

**Snapshots**: `SyncPlayHybridStateUpdate` to everybody on join/leave/leader change/source change, and at most every
5 s when scores change. `GetHybridState` / `GetContentDescriptors` (name = `SeriesName – SxxEyy – Name` for episodes,
`QuickHash` from `TryGetQuickHash`, codecs/container from the default media source).

## 7. Client core behaviour (owner: **web-core**, `shared/`)

`HybridSyncSession implements HybridSyncSessionApi` (`shared/HybridSyncSession.ts`), composed of:
- `TimeSync` (port of web `timeSync/TimeSync.js`: greedy 1 s ×3 then 60 s, 8 measurements, min-delay; plus jitter =
  stddev of RTTs) using `Transport.timeSample()`. Exposes `localToServer(ms)`, `serverToLocal(ms)`, `rttMs`, `jitterMs`.
- `SourceMapper`: `content = local·Scale + Offset` and inverse; updated from `SourceStatus`.
- `PlaybackSync`: port of `PlaybackCore` scheduling (`scheduleUnpause/Pause/Seek`, Stop) + `syncPlaybackTime` drift
  correction (SpeedToSync/SkipToSync, same defaults) in **content time**. Skip threshold =
  `max(minDelaySkipToSyncMs, own ToleranceMs from HybridState)`. `Sync` commands only replace the reference
  (`lastCommand` with `Command: 'Unpause'` semantics for extrapolation) — no rescheduling. The leader does not
  drift-correct; it still obeys Pause/Unpause/Seek/Stop commands.
- `LeaderRole`: while `isLeader` and the group is Playing, `POST SyncPlay/Hybrid/Heartbeat` every
  `heartbeatIntervalMs` and immediately on `playing`/`pause`/`waiting`/`seeked`; position = mapped content ticks,
  `When` = server-clock now.
- Buffering/ready reporting like the classic client: `POST SyncPlay/Buffering` / `SyncPlay/Ready`
  `{When, PositionTicks (content), IsPlaying, PlaylistItemId}`; `POST SyncPlay/Ping {Ping}` after each time sync.
- Metrics every `metricsIntervalMs` (`BufferingEvents` = count in last 10 min, `PlaybackDiffMs` = |last diff|).
- Queue: on `PlayQueue` updates / `GroupJoined`, refresh `GET SyncPlay/Hybrid/Content`; when the playing item changes:
  `resolveSource(content)` → `POST SyncPlay/Hybrid/Source` → `mediaLoader.load(...)` → report Ready when loaded.
- Alignment: when own status is `NeedsAlignment` and `captureAlignment` exists: after 10 s of playback capture
  `alignmentSampleSeconds` at the current local position, `POST SyncPlay/Hybrid/Alignment`; retry at most 3 times,
  60 s apart, while still `NeedsAlignment`.
- `FetchTransport` (`shared/transport/FetchTransport.ts`): implements `Transport` with global `fetch` + `WebSocket`
  (present in browsers and Node 24): options `{baseUrl, accessToken, deviceId, deviceName, client, version}`;
  KeepAlive handling; reconnect with backoff; `getSessionId()` from `GET Sessions?deviceId=` after connect.
- `redeemInvite(baseUrl, token, displayName, device)` (`shared/transport/invite.ts`) → `InviteRedeemResult`.
- `parseInviteUrl(url)` → `{ baseUrl, token }` for links like `https://host[/base]/web/#/syncplay/join?invite=TOKEN`.
- `spqh1(read: (offset, length) => Promise<Uint8Array>, size)` (`shared/hash/spqh1.ts`).
- Unit tests with vitest under `shared/**/*.test.ts` (fake clock/scheduler/transport/player).

## 8. Web (owners: **web-ui**, **web-media**)

**web-media** (`src/plugins/syncPlay/media/**`, `shared/alignment/**`, owns `package.json` dependency changes):
- `shared/alignment/spfp1.ts`: `computeSpfp1(pcm8k: Float32Array): Float32Array`, `resampleLinear(pcm, fromRate, toRate)`.
- `media/probe.ts`: `probeLocalFile(file: File): Promise<LocalFileReport>` = `{container, videoCodec, audioCodec,
  durationMs, playable: 'native'|'remux'|'remux-audio'|'unsupported', reason?}` using the browser (`canPlayType`,
  `MediaSource.isTypeSupported`) plus a container sniffer (MP4/MKV/WebM).
- `media/prepareLocalFile.ts`: `prepareLocalFile(file, report): Promise<PreparedMedia>` with
  `PreparedMedia = { attach(video: HTMLVideoElement): Promise<void>; durationMs: number|null; mode; dispose(): void }`.
  `native` → blob URL; `remux` → MKV/WebM with browser-supported codecs into fragmented MP4 over MSE without
  re-encoding (lazy loaded); `remux-audio` → additionally transcode AC3/E-AC3/DTS audio to AAC/Opus (lazy loaded
  ffmpeg.wasm single-thread core, no SharedArrayBuffer requirement). Seeking must work.
- `media/alignmentCapture.ts`: `createAlignmentCapture(file, video)` returning
  `(localStartMs, seconds) => Promise<number[] | null>`; prefer decoding the window straight from the `File`
  (ffmpeg.wasm with WORKERFS, no full copy), fallback to capturing the `<video>` element audio via Web Audio.

**web-ui** (everything else under `src/plugins/syncPlay/hybrid/**`, routing, menus, strings):
- `hybrid/HtmlVideoSyncPlayer.ts` (`SyncPlayer` over `HTMLVideoElement`), `hybrid/WebMediaLoader.ts`
  (local file via web-media; Stream via `Videos/{itemId}/stream?static=true&ApiKey=…`).
- Hybrid player page (standalone `<video>`, not jellyfin's playbackManager): overlay with leader badge, members
  (name, guest tag, source status, score, buffering), live diff, sync action, manual offset (−1 s, −100 ms, +100 ms,
  +1 s), play/pause/seek bar issuing group requests, file picker + probe report, "copy invite link".
- Routes: `syncplay/hybrid` (logged-in users; uses current apiClient token with `FetchTransport`) and public
  `syncplay/join?invite=…` (guests: display name → `redeemInvite` → join → file picker → player). Must work
  without a stored login.
- Existing SyncPlay menus (legacy `ui/groupSelectionMenu.js` and modern `apps/modern/components/AppToolbar/menus/SyncPlayMenu.tsx`):
  "New hybrid group" (POST `SyncPlay/New` with `Mode: "Hybrid"`), "Open hybrid player", "Invite guest" for hybrid groups.
  Joining a hybrid group from the list opens the hybrid page.
- Strings in `src/strings/en-us.json` and `src/strings/es.json` (keys prefixed `HybridSyncPlay`).

## 9. syncplay-mpv (owner: **mpv-client**, `../syncplay-mpv/` (sibling repository))

Node 24 + TypeScript, bundled with esbuild into `dist/syncplay-mpv.mjs`; imports the shared core from
`../jellyfin-web/src/plugins/syncPlay/shared/` (relative path or tsconfig path + esbuild alias).
- CLI: `syncplay-mpv join <invite-url> [--name N] <file>`; `syncplay-mpv login --server URL --user U` (password from
  prompt or `SYNCPLAY_MPV_PASSWORD`), `syncplay-mpv create --hybrid NAME [--item ITEM_ID] [<file>]`,
  `syncplay-mpv join --group ID [<file>]`, `syncplay-mpv invite` (prints link). Stores credentials in
  `$XDG_CONFIG_HOME/syncplay-mpv/config.json` (mode 600). i18n en/es per user conventions (catalog JSON,
  `SYNCPLAY_MPV_LANG`).
- Spawns `mpv --idle --input-ipc-server=<sock> --keep-open=yes` (+ user args), JSON IPC client with request ids,
  `observe_property` for `time-pos`, `pause`, `paused-for-cache`, `seeking`, `eof-reached`, `duration`.
- `MpvSyncPlayer implements SyncPlayer` (`speed` with `--af=scaletempo2`), distinguishes user-initiated pause/seek
  (forwarded as group requests) from programmatic ones.
- `MediaLoader`: local file via `loadfile`; Stream via `<server>/Videos/<id>/stream?static=true&ApiKey=…`.
- SPQH1 over `fs` reads; SPFP1 by decoding the window with `ffmpeg -ss S -t T -i FILE -ac 1 -ar 8000 -f f32le pipe:1`.
- On-screen messages via `show-text` (leader, sync actions). Tests with `node:test` (fake IPC) and an optional
  integration test with real `mpv --vo=null --ao=null` on an ffmpeg-generated clip.

## 10. Ownership (who may edit what)

| Agent | Repo / worktree | Owns |
|---|---|---|
| server-core | `jellyfin` wt `../wt/server-core` | `Emby.Server.Implementations/SyncPlay/{SyncPlayManager,Group}.cs`, new files in `Emby.Server.Implementations/SyncPlay/Hybrid/`, `MediaBrowser.Controller/SyncPlay/**` except `Hybrid/I*.cs` interfaces, `tests/**/SyncPlay/Hybrid*/**` + fixing existing SyncPlay tests |
| server-guests | `jellyfin` wt `../wt/server-guests` | `Jellyfin.Api/Controllers/SyncPlay*.cs`, new `Jellyfin.Api/**/SyncPlayGuest*`/`*Hybrid*` files, `Emby.Server.Implementations/SyncPlay/{Guests,ContentHash}/**`, scheduled task, middleware, `ApplicationHost.cs`/`Startup` registration lines, `tests/**/Guests/**`, `tests/**/ContentHash/**` |
| server-alignment | `jellyfin` wt `../wt/server-alignment` | `Emby.Server.Implementations/SyncPlay/Alignment/**`, `tests/**/Alignment/**` |
| web-core | `jellyfin-web` wt `../wt/web-core` | `src/plugins/syncPlay/shared/**` except `shared/alignment/**` and `contracts.ts` (additive changes allowed, report them) |
| web-media | `jellyfin-web` wt `../wt/web-media` | `src/plugins/syncPlay/media/**`, `src/plugins/syncPlay/shared/alignment/**`, `package.json`/`package-lock.json`, webpack config changes needed for wasm |
| web-ui | `jellyfin-web` wt `../wt/web-ui` | `src/plugins/syncPlay/hybrid/**`, `src/plugins/syncPlay/ui/**`, `src/apps/**` SyncPlay files, routes, `src/strings/{en-us,es}.json` |
| mpv-client | `syncplay-mpv/` (new repo) | everything in it |

Rules: never edit files owned by another agent; if you need a change there, write it in your final report under
"Requests to other owners". Code against the contracts; when the counterpart is not there yet, use a local fake.
Commit in your worktree branch with conventional commits in English, **no** Claude/Anthropic trailers or
attribution, author identity already configured (`ZeroCode0c`). Do not push. Keep classic SyncPlay behaviour intact.
