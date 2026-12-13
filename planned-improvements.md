# Planned improvements

The improvements planned for this fork (branch `tv-integration`), in priority order.

## Status

| Level | What | State |
|---|---|---|
| 1 | Report TV capabilities to jellyfin-web, drop Opus/Ogg audio direct play, allow `blob:` in the CSP | Done (commit `3f6a434`), checked on a Q80C running Tizen 9.0 |
| 3 | Native AVPlay video player (`avplayer.js`) | Phases 1–5 built and tested on the TV 2026-12-13; open items listed under phases 3 and 5 |

---

## Native AVPlay video player

### Why

Tested on a Samsung Q80C (2023, Tizen 9.0) with jellyfin-web 12.4 / server 12.4.0, 2026-12-13:

- **The HTML5 `<video>` player can't switch audio tracks.** For MKV files, `video.audioTracks` exists but has 0 entries, even while the file is playing. jellyfin-web knows this: on Tizen 8+ it sets `IsSecondaryAudio = false` on every video audio codec (`browserDeviceProfile.js`, `canPlaySecondaryAudio`).
- **As a result, every file with more than one audio track is transcoded** (`SecondaryAudioNotSupported` / `AudioCodecNotSupported`). The server re-encodes the whole 4K HEVC video to H.264 (NVENC at 100%) and turns HDR into SDR without tone-mapping, even when the chosen track is AAC or AC3.
- **Samsung's native AVPlay (`webapis.avplay`) can switch tracks.** On the same file, `getTotalTrackInfo()` listed all 8 audio tracks with their languages. `setSelectTrack('AUDIO', n)` switched audio during playback, including after a 2-minute seek, without errors or lost playback time. Someone listening at the TV confirmed that each switch played the right language.

**Goal:** add an AVPlay-based video player so that multi-track files whose selected audio codec the TV can decode play directly (or remux), without a server transcode.

### How it plugs into jellyfin-web

jellyfin-web loads extra players from `NativeShell.getPlugins()` (`src/index.ts`, `loadPlugins`). A plugin is a name on `window` that points to an async function returning a class. `pluginManager.loadPlugin` creates it with `{ events, loading, appSettings, playbackManager, globalize, appHost, appRouter, inputManager, toast, confirm, dashboard, ServerConnections }`. The Android app adds its ExoPlayer player the same way.

To choose a player, `playbackManager.getPlayer()` filters players with `canPlayMediaType` / `canPlayItem` and takes the first one, sorted by ascending `priority`. The HTML player has `priority = 1`, so ours uses `priority = 0` and answers `canPlayItem` only for video items it can handle. Anything it can't handle (audio, photos, Live TV at first) falls through to the HTML player.

### Player interface to implement

These are modelled on `src/plugins/htmlVideoPlayer/plugin.js` (jellyfin-web 12.4):

| Group | Members |
|---|---|
| Identity | `name`, `type = 'mediaplayer'`, `id = 'tizenavplayer'`, `priority = 0`, `isLocalPlayer = true` |
| Selection | `canPlayMediaType(mediaType)`, `canPlayItem(item, options)`, `supportsPlayMethod(playMethod, item)`, `getDeviceProfile(item, options)` |
| Playback | `play(options)`, `stop(destroyPlayer)`, `destroy()`, `pause()`, `unpause()`, `resume()`, `paused()`, `currentTime(ms?)`, `duration()`, `seekable()`, `getBufferedRanges()`, `currentSrc()` |
| Audio | `canSetAudioStreamIndex()` → `true`, `setAudioStreamIndex(index)`, `getSupportedAudioStreams()`, `isAudioStreamSupported(stream, profile, container)` |
| Subtitles | `setSubtitleStreamIndex(index)`, `getTextTracks()`, plus the subtitle-offset methods (can be stubs at first) |
| Volume | `setVolume`, `getVolume`, `setMute`, `isMuted`. TV hardware volume is used (`physicalvolumecontrol`), so these can be thin |
| Misc | `supports(feature)`, `getStats()`, `getPlaybackRate`/`setPlaybackRate`, `getSupportedPlaybackRates`, aspect-ratio methods |
| Events (via `events.trigger(this, …)`) | `playing`, `pause`, `unpause`, `timeupdate`, `waiting`, `volumechange`, `stopped` (with `{ src }`), `error` (with `{ type }`) |

### Mapping onto AVPlay

| jellyfin-web | AVPlay |
|---|---|
| `play({ url, playerStartPositionTicks, mediaSource, item })` | `avplay.open(url)` → `setDisplayRect(0, 0, 1920, 1080)` → `setListener(…)` → `prepareAsync` → `seekTo(startMs)` → `play()` |
| `currentTime()` / `duration()` | `getCurrentTime()` / `getDuration()` (ms) |
| `currentTime(ms)` (seek) | `seekTo(ms)` |
| `pause` / `unpause` | `pause()` / `play()` |
| `stop` | `stop()` + `close()` |
| `setAudioStreamIndex(jellyfinIndex)` | `setSelectTrack('AUDIO', avplayIndex)`. Map by the order of audio streams in `mediaSource.MediaStreams` (verify against `getTotalTrackInfo()` language and channels) |
| `timeupdate` | AVPlay `oncurrentplaytime` listener (throttle to ~250 ms) |
| `waiting` / `playing` | `onbufferingstart` / `onbufferingcomplete` |
| `stopped` | `onstreamcompleted`, or after `stop()` |
| `error` | `onerror`, mapped to `mediadecodeerror` / `network` |

Display: AVPlay renders on the video plane *behind* the web page. The player inserts an `<object type="application/avplayer">` covering the screen, and the video OSD page has to keep a transparent background while it plays (the HTML player's `videoPlayerContainer` styles are a template). Call `setDisplayRect` again on resize/4K UI scaling. Use `avplay.setStreamingProperty('SET_MODE_4K', 'TRUE')` for 4K sources.

### Device profile changes

Only while the AVPlay player is active (it supplies its own `getDeviceProfile`):

1. Remove the `IsSecondaryAudio = false` conditions from `CodecProfiles` of type `VideoAudio`. This is the actual fix for multi-track transcoding.
2. Keep audio codecs limited to what the TV decodes: aac, mp3, ac3, eac3, opus-in-video, flac (to verify), pcm. **TrueHD and DTS stay excluded** (Tizen 4+ has no DTS; TrueHD is unsupported). Files whose *selected* track is one of those still transcode audio only.
3. Ask the server to remux rather than re-encode video when only audio needs work. Check why the server re-encoded HEVC→H.264 for Babylon (reason was only `AudioCodecNotSupported`): the HLS transcoding profile allows `h264,hevc` in TS, so video stream copy should be possible. May need fMP4 HLS (`SegmentContainer=mp4`), which AVPlay supports.

### Phases

Each phase ends with a check on the real TV. Run it the same way as the AVPlay audio test: start the app in debug mode (`sdb shell 0 debug AprZAARz4r.Jellyfin`), drive it over the DevTools protocol, and have someone confirm what they see and hear.

1. **Basic playback.** ✅ *Done 2026-12-13, tested on the Q80C:* direct play with no transcode, pause/resume, seeking, stop → resume position saved, progress every 10 s, HLS transcodes through AVPlay, OSD and Back key working, no page layers covering the video. Subtitles are burned in by the server until phase 3. Note: Jellyfin only saves a resume point after 5% of the film (server default `MinResumePct`). Play/pause/seek/stop, start at the resume position, progress reported to the server (`Sessions/Playing/Progress` keeps advancing; "Continue Watching" updates). OSD shows time and allows seeking. *Check:* a single-track HEVC 4K HDR file plays directly, resumes at the right point, and reports `PlayMethod=DirectPlay`.
2. **Audio tracks.** ✅ *Done 2026-12-13:* Whiplash, Vertigo and Role Model now direct play (no ffmpeg); on Role Model, English → French → Japanese → English switched in place through jellyfin-web. The server's chosen default track is applied on start. Babylon's only English track is TrueHD, which the TV can't decode, so that choice still transcodes the audio (phase 4). Note: when the same film is replayed, jellyfin-web reuses the last audio track (`RememberAudioSelections`). Profile change 1 above plus the `setAudioStreamIndex` mapping. *Check:* Whiplash, Vertigo, 24/7 and Role Model report `DirectPlay` (no ffmpeg process on the server); switching languages from the OSD works mid-film and after seeking.
3. **Subtitles.** ✅ *Done 2026-12-13 for text subtitles.* Embedded text tracks use AVPlay's own demuxer (`setSelectTrack('TEXT')`, `onsubtitlechange`) and are drawn in an HTML layer: on Babylon, English lines appeared ~4 s after selecting them, still direct play, no ffmpeg. The server-extraction route was rejected: on first use Jellyfin reads the *whole file* to extract all subtitle tracks (Babylon, 4K over NFS: 20+ minutes, and the request waits for it). Separate subtitle files are fetched from the server as JSON cues. Bitmap formats (PGS, DVD) are burned in by the server. During a transcode the server always burns subtitles in (it does the same with the stock profile). *Still open:* ASS styling (text is shown plain), PGS without burn-in, a check with a real external .srt file.
   - External text (SRT/VTT): fetch through the server and render in an HTML layer above the video plane, driven by `timeupdate`.
   - Embedded text: AVPlay `setSelectTrack('TEXT', n)` with the `onsubtitlechange` listener, *or* extract via the server as for external subtitles (simpler and consistent).
   - PGS/VobSub: reuse jellyfin-web's libbitsub renderer if it can draw on a canvas over the video plane; otherwise fall back to server burn-in.

   *Check:* SRT, ASS (basic styling), PGS (Akira track 10).
4. **HLS / transcoded streams through AVPlay.** ✅ *Done 2026-12-13:* Babylon with TrueHD selected: `-codec:v:0 copy -codec:a:0 libfdk_aac`, so the 4K Dolby Vision/HDR video is copied, GPU at 0%, normal speed. Switching to a supported track mid-film moves it back to direct play and the server's transcode stops. For files that still need audio transcoding, play the HLS URL in AVPlay, so there's a single player path. *Check:* Babylon with a TrueHD track selected plays through audio-only transcoding (video copied) and the GPU encoder stays near idle.
5. **Hardening.** ✅ *Done 2026-12-13, except where noted:* a simulated decode error makes jellyfin-web restart the same position as a transcode (direct play at 311.7 s → transcode from 311.7 s). After a new film starts, the player asks the server to stop the previous film's transcode (`DELETE /Videos/ActiveEncodings`), then again 30 s later; Akira → Role Model left no ffmpeg behind. Suspend/resume checked with the remote (Home, then back): playback continues where it was. The user also confirmed subtitles and track switching from the OSD on screen. The native player can be switched off with `localStorage['tizen-avplayer-enabled'] = 'false'`; there is no on-screen setting for it yet.
   - App suspend/resume: pause on `visibilitychange`, resume or reopen after. Today, network requests hung after the app returned from the background.
   - Errors: report them so jellyfin-web can retry with transcoding.
   - Escape hatch: a "Use native player" toggle (stored in `localStorage`, default on) to fall back to the HTML player without reinstalling.

### Risks / open questions

- **The player interface isn't stable.** It's jellyfin-web's internal plugin API and changes between releases. Pin the jellyfin-web version this is tested against, and recheck on each server upgrade.
- **Subtitles are the most work.** The HTML player's subtitle code is tied to the `<video>` element, so most of it can't be reused directly.
- **Index mapping.** Jellyfin stream indexes (whole file) and AVPlay track indexes (per type, 1-based in the test) differ. Map by order and check against language and channels.
- **Other models.** Only tested on Tizen 9.0 (Q80C). Older TVs (Tizen 5.5–7) may behave differently. Gate the player on `tizenVersion` if needed.
- **Dolby Vision / HDR.** Check that AVPlay outputs HDR10 for DV-with-HDR10-fallback files (Babylon) and that the TV switches into HDR mode.
- **Upstream.** Worth proposing upstream once phases 1–2 are stable, since the problem affects every Tizen 8+ TV.

---

## Other open items

- ~~**Server stalls and leftover transcodes (2026-12-13).**~~ **Resolved.** Cause: the server's SQLite database (`/config`) was on NFS over Wi-Fi, so database requests took up to 30 s. While a stop report was stuck, the TV's connection limit held back a stale segment request for the old film. When it finally went out, the server restarted the old film's transcode (reproduced: two ffmpeg processes after Back + new film). After moving `/config` to local disk, requests take 30–110 ms and the same switch leaves exactly one transcode.
- **Optional safety net:** after a new playback starts, call `DELETE /Videos/ActiveEncodings?deviceId=…&playSessionId=<previous>` so a late request can never revive the previous film's transcode. Fold into the AVPlay player's `play()`.
- **Restarts at ~17:29 and ~20:10 (2026-12-13):** cause not checked yet. See `log/log_20261213.log` in the old config folder.
- **Server setting.** Enable tone-mapping (Dashboard → Playback → Transcoding) so any remaining HDR transcodes don't look washed out.
- **Upstream PRs not merged here:** #234 (reloads on resume, would interrupt playback; rejected), #177 (splash screen), #319 (Smart Hub preview). Consider the last two separately.
