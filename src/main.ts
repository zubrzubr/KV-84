import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

type VisualizerMode = "BARS" | "WAVE" | "DOTS";
type PlayerState = "playing" | "paused" | "stopped";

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

const BAR_COUNT = 32;

const state = {
  mode: "BARS" as VisualizerMode,
  playerState: "stopped" as PlayerState,
  duration: 0,
  position: 0,
  lastUpdateMs: performance.now(),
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

function setupUI() {
  const chassis = document.querySelector<HTMLElement>(".chassis");
  const statusLed = document.querySelector<HTMLElement>("#status-led");
  const trackTitleEl = document.querySelector<HTMLElement>("#track-title");
  const trackArtistEl = document.querySelector<HTMLElement>("#track-artist");
  const playerStateEl = document.querySelector<HTMLElement>("#player-state");
  const permBadgeEl = document.querySelector<HTMLElement>("#perm-badge");
  const noLyricsBadgeEl = document.querySelector<HTMLElement>("#no-lyrics-badge");
  const lyricsBarEl = document.querySelector<HTMLElement>("#lyrics-bar");
  const lyricPrevEl = document.querySelector<HTMLElement>("#lyric-prev");
  const lyricActiveEl = document.querySelector<HTMLElement>("#lyric-active");
  const lyricNextEl = document.querySelector<HTMLElement>("#lyric-next");
  const lyricUpcomingEl = document.querySelector<HTMLElement>("#lyric-upcoming");
  const lyricsToggleBtn = document.querySelector<HTMLButtonElement>("#lyrics-toggle");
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
  const canvasWrap = document.querySelector<HTMLElement>(".canvas-wrap");
  const canvas = document.querySelector<HTMLCanvasElement>("#visualizer-canvas");

  prevBtn?.addEventListener("click", () => {
    invoke("music_prev").catch((err) => console.error("music_prev failed:", err));
  });

  playPauseBtn?.addEventListener("click", () => {
    invoke("music_play_pause").catch((err) => console.error("music_play_pause failed:", err));
  });

  nextBtn?.addEventListener("click", () => {
    invoke("music_next").catch((err) => console.error("music_next failed:", err));
  });

  modeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.mode as VisualizerMode | undefined;
      if (!next) return;
      state.mode = next;
      modeButtons.forEach((b) => b.classList.toggle("is-active", b === btn));
    });
  });

  themeToggle?.addEventListener("click", () => {
    if (!chassis) return;
    const isLight = chassis.dataset.theme === "light";
    chassis.dataset.theme = isLight ? "dark" : "light";
    themeToggle.textContent = isLight ? "OP-1" : "DARK";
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
      resizeCanvas();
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
    state.lyricsEnabled = !state.lyricsEnabled;
    lyricsToggleBtn.classList.toggle("is-active", state.lyricsEnabled);
    lyricsToggleBtn.setAttribute("aria-pressed", String(state.lyricsEnabled));
    updateLyricsView(state.position, true);
  });

  closeBtn?.addEventListener("click", () => {
    getCurrentWindow().close().catch(() => {});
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
    const nextState = normalizeState(payload.playerState);
    state.playerState = nextState;
    state.duration = payload.duration > 0 ? payload.duration : 0;
    if (!state.isScrubbing) {
      state.position = payload.position >= 0 ? payload.position : 0;
      state.lastUpdateMs = performance.now();
    }

    const hasTrack = nextState !== "stopped" && payload.trackName.length > 0;
    if (trackTitleEl) {
      trackTitleEl.textContent = hasTrack ? payload.trackName : "NO SIGNAL";
    }
    if (trackArtistEl) {
      trackArtistEl.textContent = hasTrack
        ? payload.artist || payload.album || "UNKNOWN ARTIST"
        : "APPLE MUSIC STANDBY";
    }
    if (playerStateEl) {
      playerStateEl.textContent = nextState.toUpperCase();
    }
    if (playPauseBtn) {
      playPauseBtn.textContent = nextState === "playing" ? "❚❚" : "▶";
    }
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

  let logicalW = 1;
  let logicalH = 1;
  let cachedGrad: CanvasGradient | null = null;
  let cachedGradLight: boolean | null = null;
  let pendingResizeRaf = 0;

  function rebuildGradient() {
    if (!ctx) return;
    const isLight = chassis?.dataset.theme === "light";
    const deepAmber = isLight ? "#d95b00" : "#c85a00";
    const midGold = isLight ? "#ff922b" : "#ffba42";
    const grad = ctx.createLinearGradient(0, logicalH, 0, 0);
    grad.addColorStop(0, deepAmber);
    grad.addColorStop(0.55, midGold);
    grad.addColorStop(0.75, "#ff7b1c");
    grad.addColorStop(1, "#ff4d1c");
    cachedGrad = grad;
    cachedGradLight = isLight;
  }

  function resizeCanvas() {
    if (!canvas || !ctx) return;
    const rect = (canvasWrap ?? canvas).getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const nextW = Math.max(1, Math.floor(rect.width * dpr));
    const nextH = Math.max(1, Math.floor(rect.height * dpr));
    if (nextW === canvas.width && nextH === canvas.height && cachedGrad) {
      return;
    }
    logicalW = Math.max(1, rect.width);
    logicalH = Math.max(1, rect.height);
    canvas.width = nextW;
    canvas.height = nextH;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    rebuildGradient();
  }

  function scheduleResize() {
    if (pendingResizeRaf) return;
    pendingResizeRaf = requestAnimationFrame(() => {
      pendingResizeRaf = 0;
      resizeCanvas();
    });
  }

  resizeCanvas();
  if (canvasWrap && typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(() => scheduleResize());
    observer.observe(canvasWrap);
  }
  window.addEventListener("resize", scheduleResize);

  let lastFrame = performance.now();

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
        // Use live FFT bands (already attack/decay smoothed in Rust), damped when paused/stopped
        const target = isPlaying ? state.liveBins[i] : state.liveBins[i] * state.amplitude;
        state.bins[i] += (target - state.bins[i]) * Math.min(1, dt * 24);
      } else {
        // Graceful fallback to idle/dampened mock spectrum when Screen Recording permission is missing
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

    if (canvas && ctx) {
      const w = logicalW;
      const h = logicalH;
      ctx.clearRect(0, 0, w, h);

      const isLight = chassis?.dataset.theme === "light";
      if (!cachedGrad || cachedGradLight !== isLight) {
        rebuildGradient();
      }
      const deepAmber = isLight ? "#d95b00" : "#c85a00";
      const midGold = isLight ? "#ff922b" : "#ffba42";
      const hotRedOrange = "#ff4d1c";
      const vfdGrad = cachedGrad!;

      if (state.mode === "BARS") {
        const gap = 4;
        const barW = (w - gap * (BAR_COUNT - 1)) / BAR_COUNT;
        ctx.fillStyle = vfdGrad;

        for (let i = 0; i < BAR_COUNT; i++) {
          const val = state.bins[i];
          const barH = Math.max(2, val * (h - 6));
          const x = i * (barW + gap);
          const y = h - barH;
          ctx.globalAlpha = 0.25 + 0.75 * Math.min(1, val * 1.4);
          ctx.fillRect(x, y, barW, barH);

          const peakVal = state.peaks[i];
          if (peakVal > 0.03) {
            const peakY = Math.max(0, h - peakVal * (h - 6) - 3);
            ctx.fillStyle = peakVal > 0.74 ? hotRedOrange : midGold;
            ctx.globalAlpha = Math.min(1, peakVal * 2.2);
            ctx.fillRect(x, peakY, barW, 2);
            ctx.fillStyle = vfdGrad;
          }
        }
        ctx.globalAlpha = 1;
      } else if (state.mode === "WAVE") {
        ctx.beginPath();
        const midY = h * 0.5;
        for (let i = 0; i < BAR_COUNT; i++) {
          const x = (i / (BAR_COUNT - 1)) * w;
          const offset = Math.sin(state.phase * 2.2 + i * 0.4) * state.bins[i] * (h * 0.44);
          const y = midY + offset;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = vfdGrad;
        ctx.lineWidth = 4;
        ctx.globalAlpha = 0.22;
        ctx.stroke();
        ctx.lineWidth = 2;
        ctx.globalAlpha = 1;
        ctx.stroke();
      } else {
        const cellSize = w / BAR_COUNT;
        const rows = Math.max(4, Math.min(18, Math.floor(h / cellSize)));
        const radius = Math.max(1.2, Math.min(cellSize * 0.27, 6.5));
        const hotThreshold = Math.max(1, rows - Math.max(2, Math.round(rows * 0.2)));
        const midThreshold = Math.max(1, Math.floor(rows * 0.28));

        for (let i = 0; i < BAR_COUNT; i++) {
          const litRows = Math.round(state.bins[i] * rows);
          const peakRow = state.peaks[i] > 0.04
            ? Math.min(rows - 1, Math.max(0, Math.round(state.peaks[i] * rows) - 1))
            : -1;

          for (let r = 0; r < rows; r++) {
            const isLit = r < litRows;
            const isPeak = r === peakRow && peakRow >= litRows;
            const cx = i * cellSize + cellSize * 0.5;
            const cy = h - (r * cellSize + cellSize * 0.5);

            let dotColor = deepAmber;
            if (r >= hotThreshold) dotColor = hotRedOrange;
            else if (r >= midThreshold) dotColor = midGold;

            ctx.beginPath();
            ctx.arc(cx, cy, radius, 0, Math.PI * 2);
            ctx.fillStyle = dotColor;
            ctx.globalAlpha = isPeak ? 0.95 : isLit ? 0.92 : 0.09;
            ctx.fill();
          }
        }
        ctx.globalAlpha = 1;
      }
    }

    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
}

window.addEventListener("DOMContentLoaded", setupUI);
