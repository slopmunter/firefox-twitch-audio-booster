(() => {
  "use strict";

  // Guard against the script being injected twice (for example after a manual reload).
  if (globalThis.__twitchAudioBoosterInstalled) {
    return;
  }
  globalThis.__twitchAudioBoosterInstalled = true;

  const DEFAULTS = Object.freeze({
    enabled: true,
    boost: 200,
    limiter: true,
  });
  const STORAGE_KEYS = Object.keys(DEFAULTS);
  const MIN_BOOST = 100;
  const MAX_BOOST = 600;
  const BOOST_STEP = 10;
  const SMOOTHING_SECONDS = 0.025;
  const CLEANUP_DELAY_MS = 1500;

  // A DynamicsCompressorNode set up as a fast limiter. The pre-gain raises
  // quiet parts and the compressor keeps peaks from clipping harshly.
  const LIMITER = Object.freeze({
    threshold: -3,
    knee: 0,
    ratio: 20,
    attack: 0.003,
    release: 0.25,
  });

  let settings = { ...DEFAULTS };
  let settingsReady = false;
  let audioContext = null;
  let audioContextUnavailable = false;

  /** @type {WeakMap<HTMLVideoElement, object>} */
  const records = new WeakMap();
  /** @type {WeakSet<HTMLVideoElement>} */
  const failedVideos = new WeakSet();

  function clampBoost(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return DEFAULTS.boost;
    }
    const stepped = Math.round(numeric / BOOST_STEP) * BOOST_STEP;
    return Math.min(MAX_BOOST, Math.max(MIN_BOOST, stepped));
  }

  function normalizeSettings(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    return {
      enabled:
        typeof source.enabled === "boolean" ? source.enabled : DEFAULTS.enabled,
      boost:
        source.boost === undefined ? DEFAULTS.boost : clampBoost(source.boost),
      limiter:
        typeof source.limiter === "boolean" ? source.limiter : DEFAULTS.limiter,
    };
  }

  function isVideo(node) {
    return Boolean(node) && node.nodeType === 1 && node.localName === "video";
  }

  // ------------------------------------------------------------- audio graph

  function getAudioContext() {
    if (audioContext && audioContext.state !== "closed") {
      return audioContext;
    }
    if (audioContextUnavailable) {
      return null;
    }

    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (typeof AudioContextCtor !== "function") {
      audioContextUnavailable = true;
      return null;
    }

    try {
      audioContext = new AudioContextCtor({ latencyHint: "interactive" });
    } catch (_firstError) {
      try {
        audioContext = new AudioContextCtor();
      } catch (error) {
        audioContextUnavailable = true;
        console.warn("[Twitch Audio Booster] Web Audio is unavailable:", error);
        return null;
      }
    }

    audioContext.addEventListener("statechange", handleContextStateChange);
    return audioContext;
  }

  function handleContextStateChange() {
    if (!settings.enabled || !audioContext) {
      return;
    }
    if (audioContext.state === "running") {
      scanAndAttach(document);
    }
  }

  function resumeContext() {
    const context = getAudioContext();
    if (!context) {
      return;
    }
    if (context.state === "running") {
      scanAndAttach(document);
      return;
    }
    if (context.state === "closed") {
      return;
    }

    try {
      const resumed = context.resume();
      if (resumed && typeof resumed.then === "function") {
        resumed
          .then(() => {
            if (settings.enabled && context.state === "running") {
              scanAndAttach(document);
            }
          })
          .catch(() => {
            // Firefox can reject or keep this pending until the page is clicked.
          });
      }
    } catch (_error) {
      // The next user gesture or media event will try again.
    }
  }

  function wake() {
    if (!settingsReady) {
      return;
    }
    // Once a video has been captured, its audio always flows through the
    // AudioContext, even while disabled (via the dry path). Keep that context
    // alive/resumed so a previously boosted video can never go silent.
    if (!settings.enabled && !audioContext) {
      return;
    }
    resumeContext();
  }

  // Capturing a cross-origin media element without CORS would mute it. Twitch
  // plays through MSE blob URLs (same origin), so those are safe to capture.
  function canCaptureMedia(video) {
    const source = video.currentSrc || video.src;
    if (!source) {
      return false;
    }
    try {
      const url = new URL(source, document.baseURI);
      if (url.protocol === "http:" || url.protocol === "https:") {
        return url.origin === window.location.origin;
      }
      return true;
    } catch (_error) {
      return false;
    }
  }

  function routeLimiter(record, useLimiter) {
    if (record.limiterRouted === useLimiter) {
      return;
    }
    try {
      record.inputGain.disconnect();
    } catch (_error) {
      // No outgoing connections yet.
    }
    if (useLimiter) {
      record.inputGain.connect(record.compressor);
    } else {
      record.inputGain.connect(record.wetGain);
    }
    record.limiterRouted = useLimiter;
  }

  function setParam(param, value, immediate) {
    if (!audioContext) {
      return;
    }
    const now = audioContext.currentTime;
    if (immediate) {
      param.cancelScheduledValues(now);
      param.setValueAtTime(value, now);
    } else {
      param.setTargetAtTime(value, now, SMOOTHING_SECONDS);
    }
  }

  function applyToRecord(record, immediate) {
    if (!record.active || !audioContext) {
      return;
    }

    routeLimiter(record, settings.limiter);

    // 100% is the original volume, so use the untouched dry branch for it
    // (the limiter would otherwise still shave peaks above its threshold).
    const useWetPath = settings.enabled && settings.boost > MIN_BOOST;
    const preGain = useWetPath ? settings.boost / 100 : 1;
    setParam(record.inputGain.gain, preGain, immediate);
    setParam(record.dryGain.gain, useWetPath ? 0 : 1, immediate);
    setParam(record.wetGain.gain, useWetPath ? 1 : 0, immediate);
  }

  function applyCurrentSettings() {
    if (!audioContext) {
      return;
    }
    const videos = document.querySelectorAll("video");
    for (let index = 0; index < videos.length; index += 1) {
      const record = records.get(videos[index]);
      if (record && record.active) {
        applyToRecord(record, false);
      }
    }
  }

  function connectRecord(record) {
    if (record.active || !audioContext) {
      return;
    }
    const destination = audioContext.destination;
    record.source.connect(record.dryGain);
    record.dryGain.connect(destination);
    record.source.connect(record.inputGain);
    record.compressor.connect(record.wetGain);
    record.wetGain.connect(destination);
    record.active = true;
    record.limiterRouted = null;
    applyToRecord(record, true);
  }

  function disconnectRecord(record) {
    if (!record.active) {
      return;
    }
    const nodes = [
      record.source,
      record.dryGain,
      record.inputGain,
      record.compressor,
      record.wetGain,
    ];
    for (const node of nodes) {
      try {
        node.disconnect();
      } catch (_error) {
        // Already disconnected.
      }
    }
    record.active = false;
    record.limiterRouted = null;
  }

  function tryAttachVideo(video) {
    if (!settingsReady || !settings.enabled) {
      return;
    }
    if (!isVideo(video) || !video.isConnected) {
      return;
    }
    if (!audioContext || audioContext.state !== "running") {
      return;
    }
    if (failedVideos.has(video)) {
      return;
    }

    const existing = records.get(video);
    if (existing) {
      if (!existing.active) {
        connectRecord(existing);
      }
      return;
    }

    if (!canCaptureMedia(video)) {
      return;
    }

    try {
      const source = audioContext.createMediaElementSource(video);
      const inputGain = audioContext.createGain();
      const compressor = audioContext.createDynamicsCompressor();
      const dryGain = audioContext.createGain();
      const wetGain = audioContext.createGain();

      compressor.threshold.value = LIMITER.threshold;
      compressor.knee.value = LIMITER.knee;
      compressor.ratio.value = LIMITER.ratio;
      compressor.attack.value = LIMITER.attack;
      compressor.release.value = LIMITER.release;

      const record = {
        source,
        inputGain,
        compressor,
        dryGain,
        wetGain,
        active: false,
        limiterRouted: null,
      };

      connectRecord(record);
      records.set(video, record);
    } catch (error) {
      // Usually InvalidStateError: the element was already captured by another
      // script or extension, so there is nothing safe we can do with it.
      failedVideos.add(video);
      console.warn(
        "[Twitch Audio Booster] Could not capture a video element:",
        error,
      );
    }
  }

  function scanAndAttach(root) {
    if (!settingsReady || !settings.enabled) {
      return;
    }
    if (!audioContext || audioContext.state !== "running" || !root) {
      return;
    }
    if (isVideo(root)) {
      tryAttachVideo(root);
    }
    if (typeof root.querySelectorAll === "function") {
      const videos = root.querySelectorAll("video");
      for (let index = 0; index < videos.length; index += 1) {
        tryAttachVideo(videos[index]);
      }
    }
  }

  // --------------------------------------------------------- DOM / lifecycle

  function scheduleCleanup(node) {
    if (!node || node.nodeType !== 1) {
      return;
    }

    const videos = [];
    if (isVideo(node)) {
      videos.push(node);
    } else if (typeof node.querySelectorAll === "function") {
      const found = node.querySelectorAll("video");
      for (let index = 0; index < found.length; index += 1) {
        videos.push(found[index]);
      }
    }
    if (videos.length === 0) {
      return;
    }

    window.setTimeout(() => {
      for (const video of videos) {
        if (video.isConnected) {
          continue;
        }
        const record = records.get(video);
        if (record) {
          disconnectRecord(record);
        }
      }
    }, CLEANUP_DELAY_MS);
  }

  function handleMutations(mutations) {
    for (const mutation of mutations) {
      if (mutation.type !== "childList") {
        continue;
      }

      if (settings.enabled) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === 1) {
            scanAndAttach(node);
          }
        }
      }

      for (const node of mutation.removedNodes) {
        if (node.nodeType === 1) {
          scheduleCleanup(node);
        }
      }
    }
  }

  function handleMediaEvent(event) {
    const target = event.target;
    if (isVideo(target)) {
      tryAttachVideo(target);
    }
    wake();
  }

  function applySettingsChange() {
    applyCurrentSettings();

    if (!settings.enabled) {
      return;
    }
    if (!audioContext) {
      activate();
      return;
    }
    if (audioContext.state === "running") {
      scanAndAttach(document);
    } else {
      resumeContext();
    }
  }

  function activate() {
    if (!settings.enabled) {
      return;
    }
    const context = getAudioContext();
    if (!context) {
      return;
    }
    if (context.state === "running") {
      scanAndAttach(document);
    } else {
      resumeContext();
    }
  }

  function getStatus() {
    const videos = document.querySelectorAll("video");
    let attached = 0;
    let failed = 0;
    let playing = false;

    for (let index = 0; index < videos.length; index += 1) {
      const video = videos[index];
      const record = records.get(video);
      if (record && record.active) {
        attached += 1;
      }
      if (failedVideos.has(video)) {
        failed += 1;
      }
      if (!video.paused && !video.ended && video.readyState >= 2) {
        playing = true;
      }
    }

    return {
      ready: settingsReady,
      enabled: settings.enabled,
      boost: settings.boost,
      attached,
      failed,
      videos: videos.length,
      playing,
      context: audioContext ? audioContext.state : "none",
    };
  }

  // ------------------------------------------------------------- bootstrap

  const observer = new MutationObserver(handleMutations);
  observer.observe(document.documentElement || document, {
    childList: true,
    subtree: true,
  });

  for (const type of [
    "play",
    "playing",
    "loadedmetadata",
    "loadeddata",
    "canplay",
    "volumechange",
  ]) {
    document.addEventListener(type, handleMediaEvent, true);
  }

  for (const type of [
    "pointerdown",
    "mousedown",
    "touchstart",
    "keydown",
    "click",
  ]) {
    document.addEventListener(type, wake, { capture: true, passive: true });
  }

  window.addEventListener("focus", wake, true);
  window.addEventListener("pageshow", wake, true);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      wake();
    }
  });

  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync") {
      return;
    }

    const next = { ...settings };
    let changed = false;
    for (const key of STORAGE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(changes, key)) {
        next[key] =
          changes[key].newValue === undefined
            ? DEFAULTS[key]
            : changes[key].newValue;
        changed = true;
      }
    }
    if (!changed) {
      return;
    }

    settings = normalizeSettings(next);
    if (settingsReady) {
      applySettingsChange();
    }
  });

  browser.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "GET_STATUS") {
      return undefined;
    }
    return Promise.resolve(getStatus());
  });

  async function loadSettings() {
    let stored = DEFAULTS;
    try {
      stored = await browser.storage.sync.get(DEFAULTS);
    } catch (error) {
      console.warn(
        "[Twitch Audio Booster] Could not read settings, using defaults:",
        error,
      );
    }
    settings = normalizeSettings(stored);
    settingsReady = true;
    activate();
  }

  loadSettings();
})();
