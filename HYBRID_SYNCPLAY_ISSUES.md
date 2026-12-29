# Hybrid SyncPlay — known issues and backlog

Companion to `HYBRID_SYNCPLAY_SPEC.md`: what is known to be broken or missing, with the
evidence behind it. An entry stays until a test covers it.

The end-to-end harness that produced most of this lives outside the repositories, in
`../e2e` (Playwright against a real server and a real build). `E2E_BROWSER=chromium|firefox|both`
picks the browser; `E2E_REAL_FILE=/path/to.mkv` runs the fallback tests against real media.

## Open

### 1. Firefox cannot play 10-bit H.264, and for a member's own file there is no way out

**What happens.** A file with H.264 High 10 (`avc1.6e0032`, profile 110) is refused by
Firefox: it decodes plenty of H.264 and none of this. The room now says so immediately
and, when the library holds the same item, carries on with the server's stream. When the
group is watching a member's own file (`IsLocalFile`), nothing can be streamed and the
member is simply out.

**Evidence.** Reported from a real session; `Code Geass S01E01.mkv` is H.264 High 10
level 5.0, 1280x720, FLAC audio, ASS subtitles. Chromium decodes the same file natively,
which is why it only fails in Firefox.

**Not reproducible in the harness as the user sees it.** Playwright's Firefox gets H.264
through the system `libavcodec` the harness injects, and that decoder handles 10-bit, so
the harness browser is *more* capable than a stock Firefox. The harness covers the
behaviour (a clear verdict, no dead room, fallback when there is one) and cannot pin the
exact point of refusal, which differs per Firefox build.

**Worth trying.** Nothing in the browser: the decoder is missing, not misconfigured. The
real answers are the server's transcode (already the fallback) and the mpv client.

### 2. The room does not use Jellyfin's own playback UI

No fullscreen, and none of the controls Jellyfin already ships (subtitle and audio track
menus, keyboard shortcuts, remote playback). Adopting the existing player would bring
most of it at once, and should be done before building any of those pieces separately.

### 3. Subtitles are never shown

The files this is used with carry **ASS** subtitles with **OTF/TTF fonts attached inside
the Matroska**. That is not a `<track>` away: it needs the tracks and the fonts extracted
with ffmpeg.wasm and rendered by libass (JASSUB / SubtitlesOctopus). Plain `<track>` would
only cover SRT/WebVTT, which these files do not use.

### 4. No way to remove somebody from a group

A group owner cannot kick a member or revoke a guest's access short of ending the party.

### 5. A guest in the web room still has no mpv button

Somebody invited into the room sees no **Watch in mpv** button: it hands over an account,
and a guest has none. They are given a one-step link instead
(`#/syncplay/mpv?invite=…`, closed table), which skips the room altogether — so the
button inside the room is only missing for somebody who came in through the room first
and then decided they would rather watch in mpv. Offering it there would mean minting a
second guest identity for the same person, who would then be in the group twice.

One measured consequence of the guest route: a guest token cannot read `/Items/{id}`
(403), so the file dialog cannot open on the server's own copy. It opens in the guest's
media folder instead (`mediaDir`), which is the second rung of that ladder.

### 7. Handing over leaves the browser in the group too

The room does not leave when it hands the session to mpv, so the same person shows up
twice: once per device. Leaving automatically would be wrong if mpv never starts (the
room would be gone for nothing), so this wants a deliberate "mpv has it now" state rather
than a blind leave.

### 6. Reasons shown to the user are not translated

`probe.ts` builds its reasons as English strings (`This browser cannot decode h264 video
(avc1.6e0032)`), as the existing code already did. They reach the user through
`HybridSyncPlayPlayableUnsupported`, which is translated, but the reason inside it is not.

### 8. The handover still opens a terminal window

Now that the file is asked for in the desktop's file dialog, the terminal the handover
opens is only a log: it shows the sync status and holds the window open when the client
fails. Dropping it would mean sending failures somewhere a person will see them
(`notify-send`, or a dialog), which is worth doing deliberately rather than by deleting
the one place errors currently show up.

## Closed, with the test that keeps them closed

| What was wrong | Test |
| --- | --- |
| A pending leave kicked the member out of the group it had *just* created | `HybridSyncPlayManagerTests` (server), `sesion.spec.mjs` |
| A room showed another group's verdict after a second tab took the session | `sesion.spec.mjs` |
| ADTS AAC (MPEG-TS, AVI, FLV) lost all its audio on the way into MP4 | `args.wasm.test.ts` |
| FLAC refused by the MP4 muxer as experimental | `args.wasm.test.ts` |
| AC3 could not write its header | `args.wasm.test.ts` |
| No way to hand a room's session to the mpv client | `mpv.spec.mjs`, `handoff.test.ts` (both repos), `choose-file.test.ts` |
| Handing over demanded a separate CLI login, though the browser was already logged in | `SyncPlayGuestServiceTests` (handover invite), `mpv.spec.mjs` |
| A `Terminal=true` desktop entry died silently (glib falls back to a broken xterm) | measured by hand on Hyprland; `syncplay-mpv-open` picks a terminal that exists |
| The file had to be found by typing a path on a terminal | `choose-file.test.ts` (dialog, cancel, and the no-dialog fallback) |
| Watching in mpv as a guest meant going through the web room first | `mpv.spec.mjs` ("una URL normal lleva a mpv en un paso"), `links.test.ts` |
| An ffmpeg failure reported an exit code and hid its reason | — (visible in every log since) |
| Playability predicted from codec tables instead of measured | `rehearse.test.ts`, `remux.spec.mjs` |
| A generic codec string answered for the file's real profile | `probe.test.ts` |
| A member declared a local source it could not play | `respaldo.spec.mjs` |
