import { Channel, invoke } from "@tauri-apps/api/core";
import { LogicalSize } from "@tauri-apps/api/dpi";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isSfxEnabled, playSwitchClick, playTransportClick, setSfxEnabled } from "./sfx";

type VisualizerMode = "BARS" | "WAVE" | "DOTS" | "VU";
type PlayerState = "playing" | "paused" | "stopped";
type ChassisThemeKey = "dark" | "light" | "silver" | "olive";
type PhosphorPresetKey = "amber" | "green" | "blue" | "ruby" | "violet" | "mono";

const CHASSIS_ORDER: ChassisThemeKey[] = ["dark", "light", "silver", "olive"];
const CHASSIS_LABELS: Record<ChassisThemeKey, string> = {
  dark: "DARK",
  light: "OP-1",
  silver: "70S",
  olive: "FIELD",
};

interface PhosphorPalette {
  key: PhosphorPresetKey;
  label: string;
  primary: string;
  mid: string;
  secondary: string;
  hot: string;
  rgb: [number, number, number];
  bulbInner: string;
  bulbOuter: string;
}

const PHOSPHOR_ORDER: PhosphorPresetKey[] = ["amber", "green", "blue", "ruby", "violet", "mono"];
const PHOSPHORS: Record<PhosphorPresetKey, PhosphorPalette> = {
  amber: {
    key: "amber",
    label: "AMBER",
    primary: "#ffaa2b",
    mid: "#ffba42",
    secondary: "#c85a00",
    hot: "#ff4d1c",
    rgb: [255, 170, 43],
    bulbInner: "rgba(255, 175, 65, 0.16)",
    bulbOuter: "rgba(25, 14, 4, 0.85)",
  },
  green: {
    key: "green",
    label: "P31",
    primary: "#39ff14",
    mid: "#39ff14",
    secondary: "#008f2e",
    hot: "#ff4d1c",
    rgb: [57, 255, 20],
    bulbInner: "rgba(57, 255, 20, 0.14)",
    bulbOuter: "rgba(4, 18, 8, 0.88)",
  },
  blue: {
    key: "blue",
    label: "ICE",
    primary: "#00e5ff",
    mid: "#66f0ff",
    secondary: "#0077aa",
    hot: "#ff4d1c",
    rgb: [0, 229, 255],
    bulbInner: "rgba(0, 229, 255, 0.14)",
    bulbOuter: "rgba(4, 15, 20, 0.88)",
  },
  ruby: {
    key: "ruby",
    label: "RUBY",
    primary: "#ff453a",
    mid: "#ff6961",
    secondary: "#991b1b",
    hot: "#ffb347",
    rgb: [255, 69, 58],
    bulbInner: "rgba(255, 69, 58, 0.15)",
    bulbOuter: "rgba(22, 6, 6, 0.88)",
  },
  violet: {
    key: "violet",
    label: "UV",
    primary: "#e056fd",
    mid: "#eb80ff",
    secondary: "#86198f",
    hot: "#ff4d1c",
    rgb: [224, 86, 253],
    bulbInner: "rgba(224, 86, 253, 0.15)",
    bulbOuter: "rgba(18, 6, 24, 0.88)",
  },
  mono: {
    key: "mono",
    label: "MONO",
    primary: "#fafafa",
    mid: "#e4e4e7",
    secondary: "#71717a",
    hot: "#ff4d1c",
    rgb: [250, 250, 250],
    bulbInner: "rgba(250, 250, 250, 0.12)",
    bulbOuter: "rgba(12, 12, 14, 0.9)",
  },
};

const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

const VU_TICKS: { label: string; norm: number; red?: boolean }[] = [
  { label: "-20", norm: 0.0 },
  { label: "-10", norm: 0.2 },
  { label: "-7", norm: 0.34 },
  { label: "-5", norm: 0.48 },
  { label: "-3", norm: 0.61 },
  { label: "0", norm: 0.76 },
  { label: "+1", norm: 0.84, red: true },
  { label: "+2", norm: 0.92, red: true },
  { label: "+3", norm: 1.0, red: true },
];

interface MusicUpdate {
  trackName: string;
  artist: string;
  album: string;
  duration: number;
  position: number;
  playerState: string;
}

interface SpectrumPayload {
  active: boolean;
  permissionDenied: boolean;
  bands: number[];
}

interface LyricLine {
  time: number;
  text: string;
}

interface LyricsUpdate {
  trackKey: string;
  lines: LyricLine[];
  plainLyrics: string | null;
}

interface ArtworkUpdate {
  trackKey: string;
  dataUrl: string | null;
}

const BAR_COUNT = 32;
const STANDBY_TIMEOUT_MS = 60_000;
const PIN_STORAGE_KEY = "kv84-pin";
const THEME_STORAGE_KEY = "kv84-theme";
const PHOSPHOR_STORAGE_KEY = "kv84-phosphor";

const state = {
  mode: "BARS" as VisualizerMode,
  theme: "dark" as ChassisThemeKey,
  phosphor: "amber" as PhosphorPresetKey,
  playerState: "stopped" as PlayerState,
  duration: 0,
  position: 0,
  lastUpdateMs: performance.now(),
  idleSinceMs: performance.now(),
  standby: false,
  manualStandby: false,
  isStrip: false,
  pinned: false,
  savedNormalSize: { width: 680, height: 340 },
  amplitude: 0,
  liveAudioActive: false,
  isScrubbing: false,
  lyricsEnabled: true,
  lyricsLines: [] as LyricLine[],
  lastLyricIndex: -2,
  liveBins: new Float32Array(BAR_COUNT),
  bins: new Float32Array(BAR_COUNT),
  peaks: new Float32Array(BAR_COUNT),
  peakHoldTimers: new Float32Array(BAR_COUNT),
  phase: 0,
  vuLeft: { pos: 0, vel: 0 },
  vuRight: { pos: 0, vel: 0 },
  artworkImg: null as HTMLImageElement | null,
};

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function normalizeState(raw: string): PlayerState {
  const s = raw.toLowerCase();
  if (s === "playing" || s === "paused" || s === "stopped") return s;
  return "stopped";
}

function formatDb(level: number): string {
  if (level <= 0.012) return "-∞";
  const db = Math.min(3.0, Math.max(-36.0, 20 * Math.log10(level / 0.76)));
  const sign = db >= 0 ? "+" : "";
  return `${sign}${db.toFixed(1)}`;
}

function stepSpringNeedle(needle: { pos: number; vel: number }, target: number, dt: number) {
  const stiffness = 195;
  const damping = 16;
  const accel = stiffness * (target - needle.pos) - damping * needle.vel;
  needle.vel += accel * dt;
  needle.pos = Math.min(1.06, Math.max(0, needle.pos + needle.vel * dt));
}

function setupUI() {
  const chassis = document.querySelector<HTMLElement>(".chassis");
  const topBar = document.querySelector<HTMLElement>(".top-bar");
  const oledScreen = document.querySelector<HTMLElement>(".oled-screen");
  const tapeStrip = document.querySelector<HTMLElement>("#tape-strip");
  const headerReelsEl = document.querySelector<HTMLElement>("#header-reels");
  const stripReelsEl = document.querySelector<HTMLElement>("#strip-reels");
  const stripTitleEl = document.querySelector<HTMLElement>("#strip-title");
  const stripArtistEl = document.querySelector<HTMLElement>("#strip-artist");
  const stripPrevBtn = document.querySelector<HTMLButtonElement>("#strip-prev-btn");
  const stripPlayBtn = document.querySelector<HTMLButtonElement>("#strip-play-btn");
  const stripNextBtn = document.querySelector<HTMLButtonElement>("#strip-next-btn");
  const stripToggleBtn = document.querySelector<HTMLButtonElement>("#strip-toggle");
  const stripExpandBtn = document.querySelector<HTMLButtonElement>("#strip-expand");
  const stripCanvas = document.querySelector<HTMLCanvasElement>("#strip-canvas");
  const statusLed = document.querySelector<HTMLElement>("#status-led");
  const trackTitleEl = document.querySelector<HTMLElement>("#track-title");
  const trackArtistEl = document.querySelector<HTMLElement>("#track-artist");
  const playerStateEl = document.querySelector<HTMLElement>("#player-state");
  const clockHhEl = document.querySelector<HTMLElement>("#clock-hh");
  const clockMmEl = document.querySelector<HTMLElement>("#clock-mm");
  const clockSsEl = document.querySelector<HTMLElement>("#clock-ss");
  const clockColon1El = document.querySelector<HTMLElement>("#clock-colon-1");
  const clockColon2El = document.querySelector<HTMLElement>("#clock-colon-2");
  const clockDateEl = document.querySelector<HTMLElement>("#clock-date");
  const dbReadoutEl = document.querySelector<HTMLElement>("#db-readout");
  const clipDotEl = document.querySelector<HTMLElement>("#clip-dot");
  const permBadgeEl = document.querySelector<HTMLElement>("#perm-badge");
  const noLyricsBadgeEl = document.querySelector<HTMLElement>("#no-lyrics-badge");
  const lyricsBarEl = document.querySelector<HTMLElement>("#lyrics-bar");
  const lyricPrevEl = document.querySelector<HTMLElement>("#lyric-prev");
  const lyricActiveEl = document.querySelector<HTMLElement>("#lyric-active");
  const lyricNextEl = document.querySelector<HTMLElement>("#lyric-next");
  const lyricUpcomingEl = document.querySelector<HTMLElement>("#lyric-upcoming");
  const lyricsToggleBtn = document.querySelector<HTMLButtonElement>("#lyrics-toggle");
  const listToggleBtn = document.querySelector<HTMLButtonElement>("#list-toggle");
  const sysWrap = document.querySelector<HTMLElement>("#sys-wrap");
  const sysToggleBtn = document.querySelector<HTMLButtonElement>("#sys-toggle");
  const sysPopoverEl = document.querySelector<HTMLElement>("#sys-popover");
  const playlistDrawerEl = document.querySelector<HTMLElement>("#playlist-drawer");
  const playlistListEl = document.querySelector<HTMLElement>("#playlist-list");
  const shuffleToggleBtn = document.querySelector<HTMLButtonElement>("#shuffle-toggle");
  const drawerCloseBtn = document.querySelector<HTMLButtonElement>("#drawer-close");
  const sfxToggleBtn = document.querySelector<HTMLButtonElement>("#sfx-toggle");
  const pinToggleBtn = document.querySelector<HTMLButtonElement>("#pin-toggle");
  const phosphorToggleBtn = document.querySelector<HTMLButtonElement>("#phosphor-toggle");
  const timeElapsedEl = document.querySelector<HTMLElement>("#time-elapsed");
  const timeDurationEl = document.querySelector<HTMLElement>("#time-duration");
  const progressTrackEl = document.querySelector<HTMLElement>("#progress-track");
  const progressFillEl = document.querySelector<HTMLElement>("#progress-fill");
  const prevBtn = document.querySelector<HTMLButtonElement>("#prev-btn");
  const playPauseBtn = document.querySelector<HTMLButtonElement>("#play-pause-btn");
  const nextBtn = document.querySelector<HTMLButtonElement>("#next-btn");
  const modeButtons = document.querySelectorAll<HTMLButtonElement>(".mode-btn");
  const themeToggle = document.querySelector<HTMLButtonElement>("#theme-toggle");
  const closeBtn = document.querySelector<HTMLButtonElement>("#close-btn");
  const artworkCanvas = document.querySelector<HTMLCanvasElement>("#artwork-canvas");
  const canvasWrap = document.querySelector<HTMLElement>(".canvas-wrap");
  const canvas = document.querySelector<HTMLCanvasElement>("#visualizer-canvas");

  // Offscreen 40x40 canvas for 1-bit Bayer dithering
  const artScratch = document.createElement("canvas");
  artScratch.width = 40;
  artScratch.height = 40;
  const artScratchCtx = artScratch.getContext("2d", { willReadFrequently: true });
  const artworkCtx = artworkCanvas?.getContext("2d");

  function drawCassetteFallback(c: CanvasRenderingContext2D) {
    c.fillStyle = "#000";
    c.fillRect(0, 0, 40, 40);
    c.strokeStyle = "#d8d8d8";
    c.lineWidth = 2;
    c.strokeRect(5, 9, 30, 22);
    c.fillStyle = "#b0b0b0";
    c.fillRect(9, 13, 22, 9);
    c.fillStyle = "#000";
    c.beginPath();
    c.arc(14, 17.5, 2.5, 0, Math.PI * 2);
    c.arc(26, 17.5, 2.5, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = "#d8d8d8";
    c.fillRect(11, 26, 18, 4);
  }

  function renderDitheredArtwork() {
    if (!artworkCanvas || !artworkCtx || !artScratchCtx) return;
    const w = 40;
    const h = 40;
    artScratchCtx.clearRect(0, 0, w, h);

    if (state.artworkImg) {
      const img = state.artworkImg;
      const side = Math.min(img.naturalWidth || w, img.naturalHeight || h);
      const sx = ((img.naturalWidth || w) - side) * 0.5;
      const sy = ((img.naturalHeight || h) - side) * 0.5;
      artScratchCtx.drawImage(img, sx, sy, side, side, 0, 0, w, h);
    } else {
      drawCassetteFallback(artScratchCtx);
    }

    const src = artScratchCtx.getImageData(0, 0, w, h);
    const out = artworkCtx.createImageData(w, h);
    const [pr, pg, pb] = PHOSPHORS[state.phosphor].rgb;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const luma =
          0.299 * src.data[idx] + 0.587 * src.data[idx + 1] + 0.114 * src.data[idx + 2];
        const threshold = ((BAYER_4X4[y & 3][x & 3] + 0.5) / 16) * 255;
        const on = luma > threshold;
        out.data[idx] = on ? pr : 10;
        out.data[idx + 1] = on ? pg : 9;
        out.data[idx + 2] = on ? pb : 8;
        out.data[idx + 3] = on ? 245 : 180;
      }
    }
    artworkCtx.putImageData(out, 0, 0);
  }

  renderDitheredArtwork();

  function setStandby(active: boolean) {
    if (state.standby === active) return;
    state.standby = active;
    oledScreen?.classList.toggle("is-standby", active);
  }

  function wakeFromStandby() {
    state.idleSinceMs = performance.now();
    state.manualStandby = false;
    setStandby(false);
  }

  let lastClockSec = -1;
  function updateStandbyClock() {
    const nowDate = new Date();
    const sec = nowDate.getSeconds();
    if (sec === lastClockSec) return;
    lastClockSec = sec;

    if (clockHhEl) clockHhEl.textContent = String(nowDate.getHours()).padStart(2, "0");
    if (clockMmEl) clockMmEl.textContent = String(nowDate.getMinutes()).padStart(2, "0");
    if (clockSsEl) clockSsEl.textContent = String(sec).padStart(2, "0");

    const dimColon = sec % 2 === 1;
    clockColon1El?.classList.toggle("is-dim", dimColon);
    clockColon2El?.classList.toggle("is-dim", dimColon);

    if (clockDateEl) {
      clockDateEl.textContent = nowDate
        .toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })
        .replace(",", " •");
    }
  }

  if (sfxToggleBtn) {
    const enabled = isSfxEnabled();
    sfxToggleBtn.classList.toggle("is-active", enabled);
    sfxToggleBtn.setAttribute("aria-pressed", String(enabled));
    sfxToggleBtn.textContent = enabled ? "ON" : "OFF";
    sfxToggleBtn.addEventListener("click", () => {
      const next = !isSfxEnabled();
      setSfxEnabled(next);
      sfxToggleBtn.classList.toggle("is-active", next);
      sfxToggleBtn.setAttribute("aria-pressed", String(next));
      sfxToggleBtn.textContent = next ? "ON" : "OFF";
      if (next) playSwitchClick();
    });
  }

  function setSysOpen(open: boolean) {
    if (!sysPopoverEl) return;
    sysPopoverEl.hidden = !open;
    sysToggleBtn?.classList.toggle("is-active", open);
    sysToggleBtn?.setAttribute("aria-expanded", String(open));
  }

  sysToggleBtn?.addEventListener("click", () => {
    playSwitchClick();
    const isOpen = sysPopoverEl ? !sysPopoverEl.hidden : false;
    setSysOpen(!isOpen);
  });

  document.addEventListener("pointerdown", (e) => {
    if (!sysPopoverEl || sysPopoverEl.hidden) return;
    if (sysWrap && !sysWrap.contains(e.target as Node)) {
      setSysOpen(false);
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && sysPopoverEl && !sysPopoverEl.hidden) {
      setSysOpen(false);
    }
  });

  playerStateEl?.addEventListener("dblclick", () => {
    playSwitchClick();
    if (state.standby) {
      wakeFromStandby();
    } else {
      state.manualStandby = true;
      updateStandbyClock();
      setStandby(true);
    }
  });

  prevBtn?.addEventListener("click", () => {
    playTransportClick();
    wakeFromStandby();
    invoke("music_prev").catch((err) => console.error("music_prev failed:", err));
  });

  playPauseBtn?.addEventListener("click", () => {
    playTransportClick();
    wakeFromStandby();
    invoke("music_play_pause").catch((err) => console.error("music_play_pause failed:", err));
  });

  nextBtn?.addEventListener("click", () => {
    playTransportClick();
    wakeFromStandby();
    invoke("music_next").catch((err) => console.error("music_next failed:", err));
  });

  modeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.mode as VisualizerMode | undefined;
      if (!next) return;
      playSwitchClick();
      state.mode = next;
      modeButtons.forEach((b) => b.classList.toggle("is-active", b === btn));
    });
  });

  function applyChassisTheme(theme: ChassisThemeKey) {
    state.theme = theme;
    if (chassis) chassis.dataset.theme = theme;
    if (themeToggle) themeToggle.textContent = CHASSIS_LABELS[theme];
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage errors
    }
  }

  function applyPhosphorPreset(preset: PhosphorPresetKey) {
    state.phosphor = preset;
    if (chassis) chassis.dataset.phosphor = preset;
    if (phosphorToggleBtn) phosphorToggleBtn.textContent = PHOSPHORS[preset].label;
    try {
      localStorage.setItem(PHOSPHOR_STORAGE_KEY, preset);
    } catch {
      // Ignore storage errors
    }
  }

  try {
    const savedTheme = localStorage.getItem(THEME_STORAGE_KEY) as ChassisThemeKey | null;
    if (savedTheme && CHASSIS_ORDER.includes(savedTheme)) {
      applyChassisTheme(savedTheme);
    }
    const savedPhosphor = localStorage.getItem(PHOSPHOR_STORAGE_KEY) as PhosphorPresetKey | null;
    if (savedPhosphor && PHOSPHOR_ORDER.includes(savedPhosphor)) {
      applyPhosphorPreset(savedPhosphor);
      renderDitheredArtwork();
    }
  } catch {
    // Ignore storage errors
  }

  themeToggle?.addEventListener("click", () => {
    playSwitchClick();
    const idx = CHASSIS_ORDER.indexOf(state.theme);
    const next = CHASSIS_ORDER[(idx + 1) % CHASSIS_ORDER.length];
    applyChassisTheme(next);
    rebuildVisualCaches();
  });

  phosphorToggleBtn?.addEventListener("click", () => {
    playSwitchClick();
    const idx = PHOSPHOR_ORDER.indexOf(state.phosphor);
    const next = PHOSPHOR_ORDER[(idx + 1) % PHOSPHOR_ORDER.length];
    applyPhosphorPreset(next);
    rebuildVisualCaches();
    renderDitheredArtwork();
  });

  function updateLyricsView(currentPos: number, force = false) {
    const hasSynced = state.lyricsLines.length > 0;
    const hasTrack = state.playerState !== "stopped";

    if (noLyricsBadgeEl) {
      noLyricsBadgeEl.hidden = !(state.lyricsEnabled && hasTrack && !hasSynced);
    }

    if (!lyricsBarEl || !lyricActiveEl || !lyricNextEl) return;

    const showBar = state.lyricsEnabled && hasSynced && hasTrack;
    if (lyricsBarEl.hidden === showBar) {
      lyricsBarEl.hidden = !showBar;
      scheduleResize();
    }
    if (!showBar) {
      state.lastLyricIndex = -2;
      return;
    }

    let activeIdx = -1;
    for (let i = 0; i < state.lyricsLines.length; i++) {
      if (state.lyricsLines[i].time <= currentPos + 0.15) {
        activeIdx = i;
      } else {
        break;
      }
    }

    if (!force && activeIdx === state.lastLyricIndex) return;
    state.lastLyricIndex = activeIdx;

    const prevText = activeIdx - 1 >= 0 ? state.lyricsLines[activeIdx - 1].text : "";
    const activeText = activeIdx >= 0 ? state.lyricsLines[activeIdx].text : "•••";
    const nextText =
      activeIdx + 1 < state.lyricsLines.length ? state.lyricsLines[activeIdx + 1].text : "";
    const upcomingText =
      activeIdx + 2 < state.lyricsLines.length ? state.lyricsLines[activeIdx + 2].text : "";

    lyricActiveEl.classList.add("is-fading");
    requestAnimationFrame(() => {
      if (lyricPrevEl) lyricPrevEl.textContent = prevText;
      lyricActiveEl.textContent = activeText;
      lyricNextEl.textContent = nextText;
      if (lyricUpcomingEl) lyricUpcomingEl.textContent = upcomingText;
      lyricActiveEl.classList.remove("is-fading");
    });
  }

  lyricsToggleBtn?.addEventListener("click", () => {
    playSwitchClick();
    state.lyricsEnabled = !state.lyricsEnabled;
    lyricsToggleBtn.classList.toggle("is-active", state.lyricsEnabled);
    lyricsToggleBtn.setAttribute("aria-pressed", String(state.lyricsEnabled));
    updateLyricsView(state.position, true);
  });

  function setDrawerOpen(open: boolean) {
    if (!playlistDrawerEl) return;
    playlistDrawerEl.hidden = !open;
    listToggleBtn?.classList.toggle("is-active", open);
    listToggleBtn?.setAttribute("aria-pressed", String(open));
  }

  async function loadPlaylists() {
    if (!playlistListEl) return;
    playlistListEl.innerHTML = '<div class="playlist-empty">LOADING PLAYLISTS...</div>';
    try {
      const playlists = await invoke<string[]>("music_get_playlists");
      if (!playlists || playlists.length === 0) {
        playlistListEl.innerHTML = '<div class="playlist-empty">NO PLAYLISTS FOUND</div>';
        return;
      }
      playlistListEl.innerHTML = "";
      for (const name of playlists) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "playlist-item";
        btn.textContent = name;
        btn.title = name;
        btn.addEventListener("click", () => {
          playSwitchClick();
          wakeFromStandby();
          setDrawerOpen(false);
          invoke("music_play_playlist", { name }).catch((err) =>
            console.error("music_play_playlist failed:", err)
          );
        });
        playlistListEl.appendChild(btn);
      }
    } catch (err) {
      console.error("music_get_playlists failed:", err);
      playlistListEl.innerHTML = '<div class="playlist-empty">MUSIC UNAVAILABLE</div>';
    }
  }

  listToggleBtn?.addEventListener("click", () => {
    playSwitchClick();
    wakeFromStandby();
    const isOpen = playlistDrawerEl ? !playlistDrawerEl.hidden : false;
    const nextOpen = !isOpen;
    setDrawerOpen(nextOpen);
    if (nextOpen) {
      void loadPlaylists();
    }
  });

  drawerCloseBtn?.addEventListener("click", () => {
    playSwitchClick();
    setDrawerOpen(false);
  });

  shuffleToggleBtn?.addEventListener("click", () => {
    playSwitchClick();
    invoke<boolean>("music_toggle_shuffle")
      .then((enabled) => {
        shuffleToggleBtn.classList.toggle("is-active", enabled);
        shuffleToggleBtn.setAttribute("aria-pressed", String(enabled));
      })
      .catch((err) => console.error("music_toggle_shuffle failed:", err));
  });

  const appWindow = getCurrentWindow();

  function triggerWarmup() {
    if (!oledScreen) return;
    oledScreen.classList.remove("is-warming");
    void oledScreen.offsetWidth;
    oledScreen.classList.add("is-warming");
  }

  let wasHidden = false;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      wasHidden = true;
    } else if (wasHidden && document.visibilityState === "visible") {
      wasHidden = false;
      triggerWarmup();
    }
  });

  function applyPinState(pinned: boolean) {
    state.pinned = pinned;
    pinToggleBtn?.classList.toggle("is-active", pinned);
    pinToggleBtn?.setAttribute("aria-pressed", String(pinned));
    if (pinToggleBtn) pinToggleBtn.textContent = pinned ? "ON" : "OFF";
    try {
      localStorage.setItem(PIN_STORAGE_KEY, String(pinned));
    } catch {
      // Ignore storage errors
    }
    appWindow.setAlwaysOnTop(pinned).catch((err) => {
      console.error("setAlwaysOnTop failed:", err);
    });
  }

  try {
    applyPinState(localStorage.getItem(PIN_STORAGE_KEY) === "true");
  } catch {
    applyPinState(false);
  }

  pinToggleBtn?.addEventListener("click", () => {
    playSwitchClick();
    applyPinState(!state.pinned);
  });

  async function setTapeStripMode(enable: boolean) {
    if (state.isStrip === enable) return;
    if (enable) {
      state.savedNormalSize = {
        width: Math.max(520, window.innerWidth || 680),
        height: Math.max(280, window.innerHeight || 340),
      };
      state.isStrip = true;
      chassis?.classList.add("is-strip");
      try {
        await appWindow.setMinSize(new LogicalSize(520, 64));
        await appWindow.setSize(new LogicalSize(state.savedNormalSize.width, 70));
      } catch (err) {
        console.error("Failed to enter Tape Strip mode:", err);
      }
    } else {
      state.isStrip = false;
      chassis?.classList.remove("is-strip");
      try {
        await appWindow.setSize(
          new LogicalSize(state.savedNormalSize.width, Math.max(280, state.savedNormalSize.height))
        );
        await appWindow.setMinSize(new LogicalSize(520, 280));
      } catch (err) {
        console.error("Failed to exit Tape Strip mode:", err);
      }
      scheduleResize();
    }
  }

  stripToggleBtn?.addEventListener("click", () => {
    playSwitchClick();
    void setTapeStripMode(true);
  });

  stripExpandBtn?.addEventListener("click", () => {
    playSwitchClick();
    void setTapeStripMode(false);
  });

  topBar?.addEventListener("dblclick", (e) => {
    if ((e.target as HTMLElement)?.closest(".controls")) return;
    playSwitchClick();
    void setTapeStripMode(true);
  });

  tapeStrip?.addEventListener("dblclick", (e) => {
    if ((e.target as HTMLElement)?.closest(".strip-controls")) return;
    playSwitchClick();
    void setTapeStripMode(false);
  });

  stripPrevBtn?.addEventListener("click", () => {
    playTransportClick();
    wakeFromStandby();
    invoke("music_prev").catch((err) => console.error("music_prev failed:", err));
  });

  stripPlayBtn?.addEventListener("click", () => {
    playTransportClick();
    wakeFromStandby();
    invoke("music_play_pause").catch((err) => console.error("music_play_pause failed:", err));
  });

  stripNextBtn?.addEventListener("click", () => {
    playTransportClick();
    wakeFromStandby();
    invoke("music_next").catch((err) => console.error("music_next failed:", err));
  });

  closeBtn?.addEventListener("click", () => {
    appWindow.hide().catch(() => {});
  });

  let lastElapsedText = "";
  let lastDurationText = "";
  let lastAriaPct = -1;

  function renderProgress(pos: number, dur: number) {
    const clampedPos = dur > 0 ? Math.min(Math.max(pos, 0), dur) : 0;
    const ratio = dur > 0 ? clampedPos / dur : 0;
    const elapsedText = formatTime(clampedPos);
    const durationText = formatTime(dur);
    const ariaPct = Math.round(ratio * 100);

    if (timeElapsedEl && elapsedText !== lastElapsedText) {
      lastElapsedText = elapsedText;
      timeElapsedEl.textContent = elapsedText;
    }
    if (timeDurationEl && durationText !== lastDurationText) {
      lastDurationText = durationText;
      timeDurationEl.textContent = durationText;
    }
    if (progressFillEl) {
      progressFillEl.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }
    if (progressTrackEl && ariaPct !== lastAriaPct) {
      lastAriaPct = ariaPct;
      progressTrackEl.setAttribute("aria-valuenow", String(ariaPct));
    }
  }

  function scrubPositionFromEvent(clientX: number): number {
    if (!progressTrackEl || state.duration <= 0) return 0;
    const rect = progressTrackEl.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0;
    return ratio * state.duration;
  }

  progressTrackEl?.addEventListener("pointerdown", (e) => {
    if (state.duration <= 0) return;
    state.isScrubbing = true;
    progressTrackEl.classList.add("is-scrubbing");
    progressTrackEl.setPointerCapture(e.pointerId);
    renderProgress(scrubPositionFromEvent(e.clientX), state.duration);
  });

  progressTrackEl?.addEventListener("pointermove", (e) => {
    if (!state.isScrubbing) return;
    renderProgress(scrubPositionFromEvent(e.clientX), state.duration);
  });

  progressTrackEl?.addEventListener("pointerup", (e) => {
    if (!state.isScrubbing) return;
    state.isScrubbing = false;
    progressTrackEl.classList.remove("is-scrubbing");
    const targetPos = scrubPositionFromEvent(e.clientX);
    state.position = targetPos;
    state.lastUpdateMs = performance.now();
    renderProgress(targetPos, state.duration);
    invoke("music_seek", { position: targetPos }).catch((err) =>
      console.error("music_seek failed:", err)
    );
  });

  progressTrackEl?.addEventListener("pointercancel", () => {
    state.isScrubbing = false;
    progressTrackEl.classList.remove("is-scrubbing");
  });

  function applyMusicUpdate(payload: MusicUpdate) {
    const prevState = state.playerState;
    const nextState = normalizeState(payload.playerState);
    state.playerState = nextState;
    if (nextState === "playing") {
      wakeFromStandby();
    } else if (prevState === "playing") {
      state.idleSinceMs = performance.now();
    }
    state.duration = payload.duration > 0 ? payload.duration : 0;
    if (!state.isScrubbing) {
      state.position = payload.position >= 0 ? payload.position : 0;
      state.lastUpdateMs = performance.now();
    }

    const hasTrack = nextState !== "stopped" && payload.trackName.length > 0;
    const displayTitle = hasTrack ? payload.trackName : "NO SIGNAL";
    const displayArtist = hasTrack
      ? payload.artist || payload.album || "UNKNOWN ARTIST"
      : "APPLE MUSIC STANDBY";

    if (trackTitleEl) trackTitleEl.textContent = displayTitle;
    if (trackArtistEl) trackArtistEl.textContent = displayArtist;
    if (stripTitleEl) stripTitleEl.textContent = displayTitle;
    if (stripArtistEl) stripArtistEl.textContent = displayArtist;
    if (playerStateEl) {
      const showBadge = nextState !== "playing";
      playerStateEl.hidden = !showBadge;
      if (showBadge) {
        playerStateEl.textContent = nextState.toUpperCase();
      }
    }
    const playGlyph = nextState === "playing" ? "❚❚" : "▶";
    if (playPauseBtn) playPauseBtn.textContent = playGlyph;
    if (stripPlayBtn) stripPlayBtn.textContent = playGlyph;
    const isPlayingState = nextState === "playing";
    headerReelsEl?.classList.toggle("is-playing", isPlayingState);
    stripReelsEl?.classList.toggle("is-playing", isPlayingState);
    if (statusLed) {
      statusLed.classList.toggle("is-playing", nextState === "playing");
      statusLed.classList.toggle("is-paused", nextState === "paused");
    }

    if (!state.isScrubbing) {
      renderProgress(state.position, state.duration);
    }
    updateLyricsView(state.position);
  }

  listen<MusicUpdate>("music-update", (event) => {
    applyMusicUpdate(event.payload);
  }).catch((err) => {
    console.error("Failed to listen for music-update:", err);
  });

  listen<LyricsUpdate>("lyrics-update", (event) => {
    state.lyricsLines = Array.isArray(event.payload.lines) ? event.payload.lines : [];
    state.lastLyricIndex = -2;
    updateLyricsView(state.position, true);
  }).catch((err) => {
    console.error("Failed to listen for lyrics-update:", err);
  });

  listen<ArtworkUpdate>("artwork-update", (event) => {
    const url = event.payload.dataUrl;
    if (!url) {
      state.artworkImg = null;
      renderDitheredArtwork();
      return;
    }
    const img = new Image();
    img.onload = () => {
      state.artworkImg = img;
      renderDitheredArtwork();
    };
    img.onerror = () => {
      state.artworkImg = null;
      renderDitheredArtwork();
    };
    img.src = url;
  }).catch((err) => {
    console.error("Failed to listen for artwork-update:", err);
  });

  const spectrumChannel = new Channel<SpectrumPayload>();
  spectrumChannel.onmessage = (payload) => {
    state.liveAudioActive = payload.active;
    if (permBadgeEl) {
      permBadgeEl.hidden = !payload.permissionDenied;
    }
    if (payload.active && Array.isArray(payload.bands)) {
      const len = Math.min(BAR_COUNT, payload.bands.length);
      for (let i = 0; i < len; i++) {
        state.liveBins[i] = payload.bands[i];
      }
    }
  };
  invoke("start_spectrum_stream", { channel: spectrumChannel }).catch((err) => {
    console.error("Failed to start spectrum stream:", err);
  });

  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const stripCtx = stripCanvas?.getContext("2d") ?? null;
  if (stripCanvas && stripCtx) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    stripCanvas.width = Math.floor(120 * dpr);
    stripCanvas.height = Math.floor(28 * dpr);
    stripCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  let logicalW = 1;
  let logicalH = 1;
  let activeDpr = 1;
  let cachedGrad: CanvasGradient | null = null;
  let resizeDebounceTimer = 0;

  // Offscreen cache for static VU dial background (eliminates per-frame gradients & text)
  const vuBgCanvas = document.createElement("canvas");
  const vuBgCtx = vuBgCanvas.getContext("2d");
  let vuBgValid = false;

  function renderVuDialBackground(
    c: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    label: string,
    pal: PhosphorPalette
  ) {
    c.save();
    c.fillStyle = "rgba(8, 7, 6, 0.72)";
    c.strokeStyle = "rgba(255, 255, 255, 0.1)";
    c.lineWidth = 1;
    c.beginPath();
    c.roundRect(x, y, w, h, 5);
    c.fill();
    c.stroke();

    const cx = x + w * 0.5;
    const pivotY = y + h * 1.12;
    const bulbGrad = c.createRadialGradient(cx, y + h * 0.52, 2, cx, y + h * 0.52, w * 0.56);
    bulbGrad.addColorStop(0, pal.bulbInner);
    bulbGrad.addColorStop(1, pal.bulbOuter);
    c.fillStyle = bulbGrad;
    c.fillRect(x + 2, y + 2, w - 4, h - 4);

    const arcRadius = Math.min(w * 0.43, h * 0.86);
    const startAngle = -Math.PI * 0.5 - 0.74;
    const endAngle = -Math.PI * 0.5 + 0.74;
    const zeroAngle = startAngle + (endAngle - startAngle) * 0.76;

    c.beginPath();
    c.arc(cx, pivotY, arcRadius, startAngle, zeroAngle);
    c.strokeStyle = pal.primary;
    c.globalAlpha = 0.6;
    c.lineWidth = 1.4;
    c.stroke();

    c.beginPath();
    c.arc(cx, pivotY, arcRadius, zeroAngle, endAngle);
    c.strokeStyle = pal.hot;
    c.globalAlpha = 0.92;
    c.lineWidth = 2.4;
    c.stroke();

    c.font = `600 ${Math.max(7, Math.min(10, Math.floor(h * 0.085)))}px "JetBrains Mono", monospace`;
    c.textAlign = "center";
    c.textBaseline = "middle";

    for (const tick of VU_TICKS) {
      const ang = startAngle + (endAngle - startAngle) * tick.norm;
      const cos = Math.cos(ang);
      const sin = Math.sin(ang);
      const innerR = arcRadius - 5;
      const outerR = arcRadius + 2;
      const labelR = arcRadius - 13;

      c.beginPath();
      c.moveTo(cx + cos * innerR, pivotY + sin * innerR);
      c.lineTo(cx + cos * outerR, pivotY + sin * outerR);
      c.strokeStyle = tick.red ? pal.hot : pal.primary;
      c.globalAlpha = tick.red ? 0.9 : 0.75;
      c.lineWidth = tick.label === "0" ? 1.6 : 1;
      c.stroke();

      c.fillStyle = tick.red ? pal.hot : pal.primary;
      c.globalAlpha = tick.red ? 0.9 : 0.75;
      c.fillText(tick.label, cx + cos * labelR, pivotY + sin * labelR);
    }

    c.fillStyle = pal.primary;
    c.globalAlpha = 0.55;
    c.font = `700 ${Math.max(9, Math.min(13, Math.floor(h * 0.11)))}px "JetBrains Mono", monospace`;
    c.fillText(`${label}  VU`, cx, y + h * 0.74);

    // Subtle meter corner rivets & needle rest pin at -20 dB
    c.fillStyle = "rgba(255, 255, 255, 0.16)";
    c.globalAlpha = 1;
    for (const [rx, ry] of [
      [x + 7, y + 7],
      [x + w - 7, y + 7],
      [x + 7, y + h - 7],
      [x + w - 7, y + h - 7],
    ]) {
      c.beginPath();
      c.arc(rx, ry, 1.2, 0, Math.PI * 2);
      c.fill();
    }
    const restX = cx + Math.cos(startAngle) * (arcRadius - 2);
    const restY = pivotY + Math.sin(startAngle) * (arcRadius - 2);
    c.beginPath();
    c.arc(restX, restY, 1.4, 0, Math.PI * 2);
    c.fillStyle = pal.secondary;
    c.fill();

    c.restore();
  }

  function rebuildVisualCaches() {
    if (!ctx) return;
    const pal = PHOSPHORS[state.phosphor];
    const grad = ctx.createLinearGradient(0, logicalH, 0, 0);
    grad.addColorStop(0, pal.secondary);
    grad.addColorStop(0.55, pal.mid);
    grad.addColorStop(0.78, pal.primary);
    grad.addColorStop(1, pal.hot);
    cachedGrad = grad;

    if (vuBgCtx && logicalW > 1 && logicalH > 1) {
      vuBgCanvas.width = Math.max(1, Math.floor(logicalW * activeDpr));
      vuBgCanvas.height = Math.max(1, Math.floor(logicalH * activeDpr));
      vuBgCtx.setTransform(activeDpr, 0, 0, activeDpr, 0, 0);
      vuBgCtx.clearRect(0, 0, logicalW, logicalH);
      const gap = 10;
      const meterW = (logicalW - gap) * 0.5;
      renderVuDialBackground(vuBgCtx, 0, 2, meterW, logicalH - 4, "L", pal);
      renderVuDialBackground(vuBgCtx, meterW + gap, 2, meterW, logicalH - 4, "R", pal);
      vuBgValid = true;
    } else {
      vuBgValid = false;
    }
  }

  function resizeCanvas() {
    if (!canvas || !ctx) return;
    const rect = (canvasWrap ?? canvas).getBoundingClientRect();
    const rawDpr = window.devicePixelRatio || 1;
    // Cap DPR to keep WebKit 60fps on large/tall windows
    const area = rect.width * rect.height;
    const dpr = area > 260_000 ? 1 : Math.min(rawDpr, 2);
    const nextW = Math.max(1, Math.floor(rect.width * dpr));
    const nextH = Math.max(1, Math.floor(rect.height * dpr));
    if (nextW === canvas.width && nextH === canvas.height && cachedGrad) {
      return;
    }
    logicalW = Math.max(1, rect.width);
    logicalH = Math.max(1, rect.height);
    activeDpr = dpr;
    canvas.width = nextW;
    canvas.height = nextH;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    rebuildVisualCaches();
  }

  function scheduleResize() {
    if (resizeDebounceTimer) {
      window.clearTimeout(resizeDebounceTimer);
    }
    resizeDebounceTimer = window.setTimeout(() => {
      resizeDebounceTimer = 0;
      resizeCanvas();
    }, 90);
  }

  resizeCanvas();
  if (canvasWrap && typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(() => scheduleResize());
    observer.observe(canvasWrap);
  }
  window.addEventListener("resize", scheduleResize);

  function drawVUNeedle(
    c: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    needlePos: number,
    pal: PhosphorPalette
  ) {
    const cx = x + w * 0.5;
    const pivotY = y + h * 1.12;
    const arcRadius = Math.min(w * 0.43, h * 0.86);
    const startAngle = -Math.PI * 0.5 - 0.74;
    const endAngle = -Math.PI * 0.5 + 0.74;

    const clamped = Math.min(1.03, Math.max(0, needlePos));
    const needleAngle = startAngle + (endAngle - startAngle) * clamped;
    const needleLen = arcRadius + 4;
    const tailLen = 8;
    const cos = Math.cos(needleAngle);
    const sin = Math.sin(needleAngle);
    const nx = cx + cos * needleLen;
    const ny = pivotY + sin * needleLen;
    const tx = cx - cos * tailLen;
    const ty = pivotY - sin * tailLen;

    c.beginPath();
    c.moveTo(tx + 2, ty + 2);
    c.lineTo(nx + 2, ny + 2);
    c.strokeStyle = "rgba(0, 0, 0, 0.55)";
    c.lineWidth = 2.2;
    c.stroke();

    c.beginPath();
    c.moveTo(tx, ty);
    c.lineTo(nx, ny);
    c.strokeStyle = clamped > 0.76 ? pal.hot : pal.primary;
    c.lineWidth = 1.7;
    c.stroke();

    c.beginPath();
    c.arc(cx, pivotY - 2, 4.5, 0, Math.PI * 2);
    c.fillStyle = pal.secondary;
    c.fill();
    c.beginPath();
    c.arc(cx, pivotY - 2, 1.8, 0, Math.PI * 2);
    c.fillStyle = "rgba(255, 255, 255, 0.35)";
    c.fill();
  }

  let lastFrame = performance.now();
  let lastDbUpdateMs = 0;

  function tick(now: number) {
    const dt = Math.min((now - lastFrame) / 1000, 0.05);
    lastFrame = now;

    if (!state.isScrubbing && state.playerState === "playing" && state.duration > 0) {
      const elapsedSinceUpdate = (now - state.lastUpdateMs) / 1000;
      const livePos = state.position + elapsedSinceUpdate;
      renderProgress(livePos, state.duration);
      updateLyricsView(livePos);
    }

    const isPlaying = state.playerState === "playing";
    const targetAmp = isPlaying ? 1 : 0;
    const ampRate = isPlaying ? 7 : 3.5;
    state.amplitude += (targetAmp - state.amplitude) * Math.min(1, dt * ampRate);
    if (state.amplitude < 0.002 && targetAmp === 0) {
      state.amplitude = 0;
    }

    state.phase += dt * (isPlaying ? 3.2 : 0.6);

    for (let i = 0; i < BAR_COUNT; i++) {
      if (state.liveAudioActive) {
        const target = isPlaying ? state.liveBins[i] : state.liveBins[i] * state.amplitude;
        state.bins[i] += (target - state.bins[i]) * Math.min(1, dt * 24);
      } else {
        const norm = i / (BAR_COUNT - 1);
        const waveA = Math.sin(state.phase * 1.9 + i * 0.45) * 0.5 + 0.5;
        const waveB = Math.cos(state.phase * 1.1 - i * 0.28) * 0.5 + 0.5;
        const envelope = 1 - Math.abs(norm - 0.42) * 0.45;
        const targetBin = (0.18 + 0.78 * waveA * waveB) * envelope * state.amplitude;
        state.bins[i] += (targetBin - state.bins[i]) * Math.min(1, dt * 10);
      }

      if (state.bins[i] >= state.peaks[i]) {
        state.peaks[i] = state.bins[i];
        state.peakHoldTimers[i] = 0.35;
      } else if (state.peakHoldTimers[i] > 0) {
        state.peakHoldTimers[i] = Math.max(0, state.peakHoldTimers[i] - dt);
      } else {
        state.peaks[i] = Math.max(0, state.peaks[i] - dt * 0.42);
      }
    }

    // Compute L (low-mid) and R (mid-high) RMS levels for VU needles, CLIP LED, and dB readout
    let sumSqL = 0;
    for (let i = 0; i < 14; i++) sumSqL += state.bins[i] * state.bins[i];
    const rmsL = Math.sqrt(sumSqL / 14);

    let sumSqR = 0;
    for (let i = 12; i < 30; i++) sumSqR += state.bins[i] * state.bins[i];
    const rmsR = Math.sqrt(sumSqR / 18);

    const targetL = Math.min(1.02, rmsL * 1.25);
    const targetR = Math.min(1.02, rmsR * 1.32);
    stepSpringNeedle(state.vuLeft, targetL, dt);
    stepSpringNeedle(state.vuRight, targetR, dt);

    const peakMax = Math.max(targetL, targetR);
    clipDotEl?.classList.toggle("is-clipping", peakMax >= 0.85);

    if (isPlaying || (state.liveAudioActive && peakMax >= 0.06)) {
      state.idleSinceMs = now;
      if (!state.manualStandby) setStandby(false);
    } else if (!state.standby && now - state.idleSinceMs >= STANDBY_TIMEOUT_MS) {
      setStandby(true);
    }

    if (state.standby) {
      updateStandbyClock();
    }

    if (dbReadoutEl && now - lastDbUpdateMs >= 100) {
      lastDbUpdateMs = now;
      dbReadoutEl.textContent = `L:${formatDb(targetL)} R:${formatDb(targetR)}`;
    }

    if (state.isStrip && stripCtx) {
      const sw = 120;
      const sh = 28;
      stripCtx.clearRect(0, 0, sw, sh);
      const pal = PHOSPHORS[state.phosphor];
      const stripBars = 20;
      const gap = 2;
      const bw = (sw - gap * (stripBars - 1)) / stripBars;
      for (let i = 0; i < stripBars; i++) {
        const binIdx = Math.min(BAR_COUNT - 1, Math.floor((i / stripBars) * BAR_COUNT));
        const val = state.bins[binIdx];
        const bh = Math.max(2, val * (sh - 4));
        stripCtx.fillStyle = val > 0.75 ? pal.hot : pal.primary;
        stripCtx.globalAlpha = 0.25 + 0.75 * Math.min(1, val * 1.4);
        stripCtx.fillRect(i * (bw + gap), sh - bh, bw, bh);
      }
      stripCtx.globalAlpha = 1;
    }

    if (!state.isStrip && canvas && ctx) {
      const w = logicalW;
      const h = logicalH;
      ctx.clearRect(0, 0, w, h);

      if (!cachedGrad) rebuildVisualCaches();
      const pal = PHOSPHORS[state.phosphor];
      const vfdGrad = cachedGrad!;

      if (state.standby) {
        // Minimal flat breathing oscilloscope line underneath the standby clock
        const baseY = h * 0.84;
        const breathe = 0.5 + 0.5 * Math.sin(now * 0.0014);
        const amp = 1.5 + breathe * Math.min(7, h * 0.05);

        // Subtle baseline reticle
        ctx.strokeStyle = pal.primary;
        ctx.globalAlpha = 0.08;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, baseY);
        ctx.lineTo(w, baseY);
        ctx.stroke();

        ctx.beginPath();
        const steps = 48;
        for (let i = 0; i <= steps; i++) {
          const t = i / steps;
          const x = t * w;
          const env = Math.sin(t * Math.PI);
          const y = baseY + Math.sin(t * Math.PI * 3 + now * 0.0022) * amp * env;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = pal.primary;
        ctx.lineWidth = 4;
        ctx.globalAlpha = 0.14 + breathe * 0.12;
        ctx.stroke();
        ctx.lineWidth = 1.6;
        ctx.globalAlpha = 0.5 + breathe * 0.35;
        ctx.stroke();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 0.8;
        ctx.globalAlpha = 0.18 + breathe * 0.14;
        ctx.stroke();
        ctx.globalAlpha = 1;
      } else if (state.mode === "BARS") {
        const gap = 4;
        const barW = (w - gap * (BAR_COUNT - 1)) / BAR_COUNT;

        // Faint recessed channel tracks
        ctx.fillStyle = pal.secondary;
        ctx.globalAlpha = 0.06;
        for (let i = 0; i < BAR_COUNT; i++) {
          ctx.fillRect(i * (barW + gap), 4, barW, h - 4);
        }

        // Active VFD gradient bars
        ctx.fillStyle = vfdGrad;
        for (let i = 0; i < BAR_COUNT; i++) {
          const val = state.bins[i];
          const barH = Math.max(2, val * (h - 6));
          const x = i * (barW + gap);
          const y = h - barH;
          ctx.globalAlpha = 0.28 + 0.72 * Math.min(1, val * 1.4);
          ctx.fillRect(x, y, barW, barH);
        }

        // Batched horizontal VFD segment cuts
        ctx.fillStyle = "rgba(8, 7, 6, 0.55)";
        ctx.globalAlpha = 1;
        ctx.beginPath();
        for (let sy = h - 4; sy > 4; sy -= 5) {
          ctx.rect(0, sy, w, 1.2);
        }
        ctx.fill();

        // Peak-hold caps with subtle phosphor highlight
        for (let i = 0; i < BAR_COUNT; i++) {
          const peakVal = state.peaks[i];
          if (peakVal > 0.03) {
            const x = i * (barW + gap);
            const peakY = Math.max(0, h - peakVal * (h - 6) - 3);
            ctx.fillStyle = peakVal > 0.74 ? pal.hot : pal.mid;
            ctx.globalAlpha = Math.min(1, peakVal * 2.2);
            ctx.fillRect(x, peakY, barW, 2);
            ctx.fillStyle = "#ffffff";
            ctx.globalAlpha = Math.min(0.45, peakVal * 0.6);
            ctx.fillRect(x, peakY, barW, 0.8);
          }
        }
        ctx.globalAlpha = 1;
      } else if (state.mode === "WAVE") {
        const midY = h * 0.5;

        // Subtle oscilloscope graticule
        ctx.strokeStyle = pal.primary;
        ctx.globalAlpha = 0.08;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, midY);
        ctx.lineTo(w, midY);
        for (let t = 1; t < 8; t++) {
          const gx = (t / 8) * w;
          ctx.moveTo(gx, midY - 4);
          ctx.lineTo(gx, midY + 4);
        }
        ctx.stroke();

        // Smooth quadratic Bezier waveform path
        ctx.beginPath();
        let prevX = 0;
        let prevY = midY + Math.sin(state.phase * 2.2) * state.bins[0] * (h * 0.44);
        ctx.moveTo(prevX, prevY);
        for (let i = 1; i < BAR_COUNT; i++) {
          const x = (i / (BAR_COUNT - 1)) * w;
          const offset = Math.sin(state.phase * 2.2 + i * 0.4) * state.bins[i] * (h * 0.44);
          const y = midY + offset;
          const midX = (prevX + x) * 0.5;
          const ctrlY = (prevY + y) * 0.5;
          ctx.quadraticCurveTo(prevX, prevY, midX, ctrlY);
          prevX = x;
          prevY = y;
        }
        ctx.lineTo(prevX, prevY);

        // Multi-pass CRT phosphor beam (halo + body + white core)
        ctx.strokeStyle = vfdGrad;
        ctx.lineWidth = 5;
        ctx.globalAlpha = 0.16;
        ctx.stroke();
        ctx.lineWidth = 2.2;
        ctx.globalAlpha = 0.95;
        ctx.stroke();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 0.8;
        ctx.globalAlpha = 0.25;
        ctx.stroke();
        ctx.globalAlpha = 1;
      } else if (state.mode === "DOTS") {
        const cellSize = w / BAR_COUNT;
        const rows = Math.max(6, Math.min(18, Math.floor(h / cellSize)));
        const rowStep = Math.min(cellSize, h / rows);
        const radius = Math.max(1.4, Math.min(cellSize * 0.28, rowStep * 0.34, 5.5));
        const haloRadius = radius * 1.55;
        const coreRadius = radius * 0.42;
        const hotThreshold = Math.max(1, rows - Math.max(2, Math.round(rows * 0.2)));
        const midThreshold = Math.max(1, Math.floor(rows * 0.28));

        // 1. Unlit LED matrix sockets
        ctx.fillStyle = pal.secondary;
        ctx.globalAlpha = 0.11;
        ctx.beginPath();
        for (let i = 0; i < BAR_COUNT; i++) {
          const litRows = Math.round(state.bins[i] * rows);
          const peakRow = state.peaks[i] > 0.04
            ? Math.min(rows - 1, Math.max(0, Math.round(state.peaks[i] * rows) - 1))
            : -1;
          const cx = i * cellSize + cellSize * 0.5;
          for (let r = 0; r < rows; r++) {
            if (r < litRows || r === peakRow) continue;
            const cy = h - (r * rowStep + rowStep * 0.5);
            ctx.moveTo(cx + radius, cy);
            ctx.arc(cx, cy, radius, 0, Math.PI * 2);
          }
        }
        ctx.fill();

        // 2. Soft phosphor halo behind all lit & peak LEDs (no shadowBlur needed)
        ctx.fillStyle = pal.primary;
        ctx.globalAlpha = 0.18;
        ctx.beginPath();
        for (let i = 0; i < BAR_COUNT; i++) {
          const litRows = Math.round(state.bins[i] * rows);
          const peakRow = state.peaks[i] > 0.04
            ? Math.min(rows - 1, Math.max(0, Math.round(state.peaks[i] * rows) - 1))
            : -1;
          const cx = i * cellSize + cellSize * 0.5;
          for (let r = 0; r < rows; r++) {
            if (!(r < litRows || r === peakRow)) continue;
            const cy = h - (r * rowStep + rowStep * 0.5);
            ctx.moveTo(cx + haloRadius, cy);
            ctx.arc(cx, cy, haloRadius, 0, Math.PI * 2);
          }
        }
        ctx.fill();

        // 3. Lit LED bodies in 3 color bands
        const bands: [number, number, string][] = [
          [0, midThreshold, pal.secondary],
          [midThreshold, hotThreshold, pal.mid],
          [hotThreshold, rows, pal.hot],
        ];
        ctx.globalAlpha = 0.94;
        for (const [rMin, rMax, color] of bands) {
          ctx.fillStyle = color;
          ctx.beginPath();
          for (let i = 0; i < BAR_COUNT; i++) {
            const litRows = Math.round(state.bins[i] * rows);
            const cx = i * cellSize + cellSize * 0.5;
            for (let r = rMin; r < Math.min(rMax, litRows); r++) {
              const cy = h - (r * rowStep + rowStep * 0.5);
              ctx.moveTo(cx + radius, cy);
              ctx.arc(cx, cy, radius, 0, Math.PI * 2);
            }
          }
          ctx.fill();
        }

        // 4. Distinct peak-hold LED caps
        ctx.fillStyle = pal.hot;
        ctx.globalAlpha = 0.98;
        ctx.beginPath();
        for (let i = 0; i < BAR_COUNT; i++) {
          const litRows = Math.round(state.bins[i] * rows);
          const peakRow = state.peaks[i] > 0.04
            ? Math.min(rows - 1, Math.max(0, Math.round(state.peaks[i] * rows) - 1))
            : -1;
          if (peakRow >= litRows) {
            const cx = i * cellSize + cellSize * 0.5;
            const cy = h - (peakRow * rowStep + rowStep * 0.5);
            ctx.moveTo(cx + radius * 1.05, cy);
            ctx.arc(cx, cy, radius * 1.05, 0, Math.PI * 2);
          }
        }
        ctx.fill();

        // 5. Crisp bright diode core on lit & peak LEDs
        ctx.fillStyle = "#ffffff";
        ctx.globalAlpha = 0.32;
        ctx.beginPath();
        for (let i = 0; i < BAR_COUNT; i++) {
          const litRows = Math.round(state.bins[i] * rows);
          const peakRow = state.peaks[i] > 0.04
            ? Math.min(rows - 1, Math.max(0, Math.round(state.peaks[i] * rows) - 1))
            : -1;
          const cx = i * cellSize + cellSize * 0.5;
          for (let r = 0; r < rows; r++) {
            if (!(r < litRows || r === peakRow)) continue;
            const cy = h - (r * rowStep + rowStep * 0.5);
            ctx.moveTo(cx + coreRadius, cy);
            ctx.arc(cx, cy, coreRadius, 0, Math.PI * 2);
          }
        }
        ctx.fill();
        ctx.globalAlpha = 1;
      } else {
        if (!vuBgValid) rebuildVisualCaches();
        if (vuBgValid) {
          ctx.drawImage(vuBgCanvas, 0, 0, w, h);
        }
        const gap = 10;
        const meterW = (w - gap) * 0.5;
        drawVUNeedle(ctx, 0, 2, meterW, h - 4, state.vuLeft.pos, pal);
        drawVUNeedle(ctx, meterW + gap, 2, meterW, h - 4, state.vuRight.pos, pal);
      }
    }

    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
}

window.addEventListener("DOMContentLoaded", setupUI);
