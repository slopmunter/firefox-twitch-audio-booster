# Twitch Audio Booster

A Firefox extension that makes Twitch louder — up to **600%** (6×) volume — using the Web Audio API. It works on Twitch streams, clips, VODs, and embedded players, and survives Twitch's single-page navigation.

## Features

- **100%–600% volume boost** with a slider and quick presets (1×, 1.5×, 2×, 3×, 4.5×, 6×).
- **One-click on/off** toggle. Off means the original, unboosted audio.
- **Clip protection** (on by default): a fast limiter/compressor that tames peaks so high boost levels sound loud instead of harsh. Turn it off for raw gain.
- **Twitch-aware status** in the popup: shows whether the current tab's player is being boosted, is paused/loading, or needs a click to start.
- **Persistent and synced**: settings are saved in `browser.storage.sync` (Firefox Sync when signed in) and apply to every Twitch tab and embedded player.
- **No page clutter**: no injected buttons, styles, or network requests. Everything is controlled from the toolbar popup.

Default settings: boost **on**, **200%**, clip protection **on**.

## Install

### Load unpacked (development / temporary)

1. Open Firefox and go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select `twitch-audio-booster/manifest.json` (or the packaged `twitch-audio-booster-1.0.0.xpi`).
4. Pin **Twitch Audio Booster** from the extensions toolbar menu so its popup is easy to reach.

Temporary add-ons are removed when Firefox restarts. If you install it while a Twitch tab is already open, reload that tab so the content script gets injected (the popup will also tell you).

### Install permanently

Release Firefox only installs signed add-ons. Upload the XPI to [addons.mozilla.org](https://addons.mozilla.org/developers/) for signing, or use Firefox Developer Edition / Nightly with signature enforcement disabled for personal builds.

An unsigned build is included at `twitch-audio-booster-1.0.0.xpi` for temporary loading and signing.

## Usage

1. Open any Twitch stream, clip, or VOD.
2. Click the **Twitch Audio Booster** icon in the toolbar.
3. Drag the slider or pick a preset.

Notes:

- **Twitch's own player volume still applies.** The extension multiplies whatever Twitch sends to the speakers: Twitch at 50% with a 200% boost is about the original volume, while Twitch at 100% with 200% is twice as loud.
- **Clip protection** is recommended above 200%. Without it, the extra gain can clip (distort) on loud streams.
- If the popup says **"Click the Twitch player to activate the boost"**, click once inside the Twitch tab. Firefox's autoplay rules require a user gesture on the page before Web Audio processing can start. After that click, the boost activates and stays active until the page is reloaded.
- The extension boosts every playing video in the Twitch frame, including ads, and applies inside embedded `player.twitch.tv` iframes on other sites. The popup's live status only tracks tabs whose URL is on `twitch.tv`; settings still apply to embeds elsewhere.

## Popup status messages

| Status | Meaning |
| --- | --- |
| **Boosting this tab** | A playing Twitch player is connected and boosted. |
| **Player ready — boost is on** | A player is connected but not currently playing (paused, loading, or still muted/paused by Twitch). It will boost as soon as audio plays. |
| **Click the Twitch player to activate the boost** | A player was found, but Firefox is waiting for a click inside the page before audio processing can start. |
| **Waiting for a Twitch player…** | No `<video>` element exists yet in the tab. |
| **Reload this Twitch tab to activate the booster** | The tab was open before the extension was loaded/reloaded, so its content script is missing. |
| **Boost paused — original volume** | The top toggle is off; audio passes through unboosted. |
| **Open a Twitch tab to use the boost** | The active tab is not a Twitch page. Settings can still be changed and will apply to Twitch tabs/embeds. |

## How it works

```text
                 ┌──────────── dry (unity) ────────────┐
<video> ──► MediaElementAudioSourceNode ──► dryGain ──► destination (speakers)
                 │
                 └─► preGain (1.0–6.0) ─► limiter? ─► wetGain ─► destination
```

- `content.js` runs at `document_start` in every `https://twitch.tv/*` and `https://*.twitch.tv/*` frame (`all_frames: true`), so it also covers `player.twitch.tv` embeds.
- A `MutationObserver` plus capture-phase media event listeners (`play`, `playing`, `loadedmetadata`, etc.) find newly created or replaced `<video>` elements. This matters because Twitch swaps players during SPA navigation.
- Each video is captured once with `AudioContext.createMediaElementSource()`.
  - The **dry** branch is used when the boost is off, keeping the original audio untouched after capture.
  - The **wet** branch applies the pre-gain, optionally passes through a `DynamicsCompressorNode` configured as a limiter (threshold −3 dB, ratio 20:1, attack 3 ms, release 250 ms), then goes to the output.
  - Switching on/off crossfades between the branches over ~25 ms, and gain changes ramp smoothly to avoid clicks.
- The audio graph is attached only after the `AudioContext` is actually `running`, so the extension never makes a stream silent while waiting for autoplay permission. Contexts start/resume on page gestures (`pointerdown`, `keydown`, `click`, etc.) and on media events.
- Cross-origin progressive media URLs are skipped instead of being captured (capturing cross-origin media without CORS would mute it). Twitch's streams use same-origin MSE `blob:` URLs, so normal playback is boosted.
- If the content script is disabled after capturing a video, that video stays routed through the dry branch at unity gain. New videos are simply left alone while disabled.
- Removed video elements are disconnected from the graph after a short grace period; re-adding the same element reuses its existing source node.
- The popup reads/writes `enabled`, `boost`, and `limiter` in `browser.storage.sync`. Content scripts listen to `storage.onChanged`, so changes apply instantly across all Twitch tabs and frames.

## Permissions and privacy

| Permission | Why |
| --- | --- |
| `storage` | Save boost/enabled/limiter settings in `browser.storage.sync`. |
| `activeTab` | Let the popup read the current tab's URL and ask its content script for live player status when you open the popup. |

Content scripts are statically scoped to `twitch.tv` and its subdomains. Twitch embeds in iframes are covered because the content script runs in the `player.twitch.tv` frame itself.

- No analytics, telemetry, ads, or external requests.
- No data collection or transmission; declared as `required: ["none"]` in the manifest.
- The extension makes no DOM/style changes to Twitch pages.

## Limitations

- **Autoplay gesture requirement**: Firefox may block Web Audio until the page is clicked once after loading. The popup tells you when this is needed.
- **Cross-origin media**: Direct HTTP(S) video from another origin without CORS is intentionally skipped to avoid muting it. Twitch's normal MSE playback is unaffected.
- **Twitch changes**: The extension finds standard `<video>` elements. If Twitch moves playback into a closed shadow root or stops using a `<video>` element, discovery would need updating.
- **Ads**: Ads play through the same video element and are boosted while the extension is enabled.
- **Clip protection is a limiter, not a maximizer**: it reduces peaks to prevent harsh distortion while preserving the gain increase. Very high boost values with limiter off can clip heavily.

## Project layout

```text
twitch-audio-booster/
├── manifest.json        Manifest V3 (Firefox) definition
├── content.js           Web Audio boosting + player discovery + status API
├── popup.html           Toolbar popup markup
├── popup.css            Popup styling (Twitch-inspired dark theme)
├── popup.js             Popup controls, persistence, and status polling
├── icons/
│   ├── icon.svg         Vector icon source
│   └── icon-{16,32,48,96,128}.png
└── README.md
```

## Development

Check syntax and lint the extension:

```bash
node --check twitch-audio-booster/content.js
node --check twitch-audio-booster/popup.js
npx --yes web-ext lint --source-dir twitch-audio-booster
```

Rebuild the XPI (unsigned zip with `manifest.json` at its root):

```bash
cd twitch-audio-booster
zip -r ../twitch-audio-booster-1.0.0.xpi manifest.json content.js popup.html popup.css popup.js icons/icon-16.png icons/icon-32.png icons/icon-48.png icons/icon-96.png icons/icon-128.png
```

To test changes, click **Reload** next to the add-on in `about:debugging#/runtime/this-firefox`, then reload the Twitch tab.
