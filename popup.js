"use strict";

const DEFAULTS = Object.freeze({
  enabled: true,
  boost: 200,
  limiter: true,
});
const MIN_BOOST = 100;
const MAX_BOOST = 600;
const BOOST_STEP = 10;
const SAVE_DEBOUNCE_MS = 120;
const STATUS_POLL_MS = 1500;
const STATUS_REFRESH_DELAY_MS = 350;

const els = {
  popup: document.getElementById("popup"),
  enabled: document.getElementById("enabled"),
  status: document.getElementById("status"),
  statusText: document.getElementById("statusText"),
  boost: document.getElementById("boost"),
  boostValue: document.getElementById("boostValue"),
  boostMultiplier: document.getElementById("boostMultiplier"),
  presets: document.querySelector(".presets"),
  limiter: document.getElementById("limiter"),
  reset: document.getElementById("reset"),
};

let state = { ...DEFAULTS };
let saveTimer = null;
let writeChain = Promise.resolve();
let statusRequestId = 0;
let statusRefreshTimer = null;
let pollTimer = null;

// --------------------------------------------------------------- settings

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

function formatMultiplier(boost) {
  const multiplier = boost / 100;
  const formatted = Number.isInteger(multiplier)
    ? String(multiplier)
    : multiplier.toFixed(1);
  return `${formatted}×`;
}

function render() {
  const isOff = !state.enabled;
  const multiplier = formatMultiplier(state.boost);

  els.popup.classList.toggle("is-off", isOff);
  els.enabled.checked = state.enabled;
  els.boost.value = String(state.boost);
  els.boostValue.textContent = String(state.boost);
  els.boostMultiplier.textContent = `${multiplier} volume`;
  els.boost.setAttribute(
    "aria-valuetext",
    `${state.boost} percent, ${multiplier} original volume`,
  );
  els.limiter.checked = state.limiter;

  const fillPercent =
    ((state.boost - MIN_BOOST) / (MAX_BOOST - MIN_BOOST)) * 100;
  els.boost.style.setProperty("--fill", `${fillPercent}%`);

  const presetButtons = els.presets.querySelectorAll("button[data-boost]");
  for (const button of presetButtons) {
    const active = Number(button.dataset.boost) === state.boost;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  }
}

function saveNow() {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }

  const snapshot = {
    enabled: state.enabled,
    boost: state.boost,
    limiter: state.limiter,
  };

  writeChain = writeChain
    .then(() => browser.storage.sync.set(snapshot))
    .catch((error) => {
      console.error("[Twitch Audio Booster] Could not save settings:", error);
    });

  return writeChain;
}

function scheduleSave() {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
  }
  saveTimer = setTimeout(saveNow, SAVE_DEBOUNCE_MS);
}

// ----------------------------------------------------------------- status

function setStatus(kind, text) {
  if (els.status.dataset.state !== kind) {
    els.status.dataset.state = kind;
  }
  if (els.statusText.textContent !== text) {
    els.statusText.textContent = text;
  }
}

function isTwitchUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return false;
    }
    return url.hostname === "twitch.tv" || url.hostname.endsWith(".twitch.tv");
  } catch (_error) {
    return false;
  }
}

async function refreshStatus() {
  const requestId = (statusRequestId += 1);

  let tab = null;
  try {
    [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  } catch (_error) {
    if (requestId === statusRequestId) {
      setStatus("idle", "Ready for Twitch tabs");
    }
    return;
  }
  if (requestId !== statusRequestId) {
    return;
  }
  if (!tab || !tab.url) {
    setStatus("idle", "Ready for Twitch tabs");
    return;
  }
  if (!isTwitchUrl(tab.url)) {
    setStatus("idle", "Open a Twitch tab to use the boost");
    return;
  }
  if (typeof tab.id !== "number") {
    setStatus("idle", "Ready for Twitch tabs");
    return;
  }

  let info = null;
  try {
    info = await browser.tabs.sendMessage(
      tab.id,
      { type: "GET_STATUS" },
      { frameId: 0 },
    );
  } catch (_error) {
    info = null;
  }
  if (requestId !== statusRequestId) {
    return;
  }

  if (!info || typeof info.attached !== "number") {
    if (tab.status === "loading") {
      setStatus("idle", "Twitch is loading…");
    } else {
      setStatus("warn", "Reload this Twitch tab to activate the booster");
    }
    return;
  }

  if (!state.enabled) {
    setStatus("off", "Boost paused — original volume");
    return;
  }
  if (!info.ready) {
    setStatus("idle", "Starting up…");
    return;
  }
  if (info.attached > 0) {
    if (info.context !== "running") {
      setStatus("warn", "Click the Twitch player to activate the boost");
    } else if (info.playing) {
      setStatus("active", "Boosting this tab");
    } else {
      setStatus("active", "Player ready — boost is on");
    }
    return;
  }
  if (info.failed > 0) {
    setStatus("warn", "Couldn’t boost this player — try reloading");
    return;
  }
  if (info.videos > 0) {
    if (info.context === "running") {
      setStatus("warn", "Waiting for the Twitch player to start");
    } else {
      setStatus("warn", "Click the Twitch player to activate the boost");
    }
    return;
  }

  setStatus("idle", "Waiting for a Twitch player…");
}

function refreshStatusSoon() {
  if (statusRefreshTimer !== null) {
    clearTimeout(statusRefreshTimer);
  }
  statusRefreshTimer = setTimeout(() => {
    statusRefreshTimer = null;
    refreshStatus();
  }, STATUS_REFRESH_DELAY_MS);
}

// ------------------------------------------------------------------ wiring

function wireEvents() {
  els.enabled.addEventListener("change", () => {
    state.enabled = els.enabled.checked;
    render();
    saveNow();
    refreshStatus();
    refreshStatusSoon();
  });

  els.limiter.addEventListener("change", () => {
    state.limiter = els.limiter.checked;
    render();
    saveNow();
  });

  els.boost.addEventListener("input", () => {
    state.boost = clampBoost(els.boost.value);
    render();
    scheduleSave();
  });

  els.boost.addEventListener("change", () => {
    state.boost = clampBoost(els.boost.value);
    render();
    saveNow();
  });

  els.presets.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) {
      return;
    }
    const button = event.target.closest("button[data-boost]");
    if (!button) {
      return;
    }
    state.boost = clampBoost(button.dataset.boost);
    render();
    saveNow();
  });

  els.reset.addEventListener("click", () => {
    state = { ...DEFAULTS };
    render();
    saveNow();
    refreshStatus();
    refreshStatusSoon();
  });

  window.addEventListener("pagehide", () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (statusRefreshTimer !== null) {
      clearTimeout(statusRefreshTimer);
      statusRefreshTimer = null;
    }
    if (saveTimer !== null) {
      saveNow();
    }
  });
}

async function init() {
  let stored = DEFAULTS;
  try {
    stored = await browser.storage.sync.get(DEFAULTS);
  } catch (error) {
    console.error(
      "[Twitch Audio Booster] Could not load settings, using defaults:",
      error,
    );
  }

  state = normalizeSettings(stored);
  render();
  wireEvents();
  refreshStatus();
  pollTimer = window.setInterval(refreshStatus, STATUS_POLL_MS);
}

init();
