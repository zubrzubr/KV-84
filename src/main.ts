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

const BAR_COUNT = 32;
const DOT_ROWS = 8;

const state = {
  mode: "BARS" as VisualizerMode,
  playerState: "stopped" as PlayerState,
  duration: 0,
  position: 0,
  lastUpdateMs: performance.now(),
  amplitude: 0,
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
  const timeElapsedEl = document.querySelector<HTMLElement>("#time-elapsed");
  const timeDurationEl = document.querySelector<HTMLElement>("#time-duration");
  const progressTrackEl = document.querySelector<HTMLElement>("#progress-track");
  const progressFillEl = document.querySelector<HTMLElement>("#progress-fill");
  const modeButtons = document.querySelectorAll<HTMLButtonElement>(".mode-btn");
  const themeToggle = document.querySelector<HTMLButtonElement>("#theme-toggle");
  const closeBtn = document.querySelector<HTMLButtonElement>("#close-btn");
  const canvas = document.querySelector<HTMLCanvasElement>("#visualizer-canvas");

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

  closeBtn?.addEventListener("click", () => {
    getCurrentWindow().close().catch(() => {});
  });

  function renderProgress(pos: number, dur: number) {
    const clampedPos = dur > 0 ? Math.min(Math.max(pos, 0), dur) : 0;
    const pct = dur > 0 ? (clampedPos / dur) * 100 : 0;
    if (timeElapsedEl) timeElapsedEl.textContent = formatTime(clampedPos);
    if (timeDurationEl) timeDurationEl.textContent = formatTime(dur);
    if (progressFillEl) progressFillEl.style.width = `${pct.toFixed(2)}%`;
    if (progressTrackEl) progressTrackEl.setAttribute("aria-valuenow", String(Math.round(pct)));
  }

  function applyMusicUpdate(payload: MusicUpdate) {
    const nextState = normalizeState(payload.playerState);
    state.playerState = nextState;
    state.duration = payload.duration > 0 ? payload.duration : 0;
    state.position = payload.position >= 0 ? payload.position : 0;
    state.lastUpdateMs = performance.now();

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
    if (statusLed) {
      statusLed.classList.toggle("is-playing", nextState === "playing");
      statusLed.classList.toggle("is-paused", nextState === "paused");
    }

    renderProgress(state.position, state.duration);
  }

  listen<MusicUpdate>("music-update", (event) => {
    applyMusicUpdate(event.payload);
  }).catch((err) => {
    console.error("Failed to listen for music-update:", err);
  });

  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  function resizeCanvas() {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);

  let lastFrame = performance.now();

  function tick(now: number) {
    const dt = Math.min((now - lastFrame) / 1000, 0.05);
    lastFrame = now;

    if (state.playerState === "playing" && state.duration > 0) {
      const elapsedSinceUpdate = (now - state.lastUpdateMs) / 1000;
      renderProgress(state.position + elapsedSinceUpdate, state.duration);
    }

    // Smoothly fade spectrum up when playing, dampen down when paused/stopped
    const targetAmp = state.playerState === "playing" ? 1 : 0;
    const ampRate = state.playerState === "playing" ? 7 : 3.5;
    state.amplitude += (targetAmp - state.amplitude) * Math.min(1, dt * ampRate);
    if (state.amplitude < 0.002 && targetAmp === 0) {
      state.amplitude = 0;
    }

    state.phase += dt * (state.playerState === "playing" ? 3.2 : 0.6);

    for (let i = 0; i < BAR_COUNT; i++) {
      const norm = i / (BAR_COUNT - 1);
      const waveA = Math.sin(state.phase * 1.9 + i * 0.45) * 0.5 + 0.5;
      const waveB = Math.cos(state.phase * 1.1 - i * 0.28) * 0.5 + 0.5;
      const envelope = 1 - Math.abs(norm - 0.42) * 0.45;
      const targetBin = (0.18 + 0.78 * waveA * waveB) * envelope * state.amplitude;
      state.bins[i] += (targetBin - state.bins[i]) * Math.min(1, dt * 10);

      // Peak-hold tracking: linger briefly, then fall slower than the bars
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
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      ctx.clearRect(0, 0, w, h);

      const isLight = chassis?.dataset.theme === "light";
      const deepAmber = isLight ? "#d95b00" : "#c85a00";
      const midGold = isLight ? "#ff922b" : "#ffba42";
      const hotRedOrange = "#ff4d1c";
      const glowColor = isLight ? "rgba(255, 123, 28, 0.55)" : "rgba(255, 168, 40, 0.62)";

      const vfdGrad = ctx.createLinearGradient(0, h, 0, 0);
      vfdGrad.addColorStop(0, deepAmber);
      vfdGrad.addColorStop(0.55, midGold);
      vfdGrad.addColorStop(0.75, "#ff7b1c");
      vfdGrad.addColorStop(1, hotRedOrange);

      if (state.mode === "BARS") {
        const gap = 4;
        const barW = (w - gap * (BAR_COUNT - 1)) / BAR_COUNT;
        ctx.fillStyle = vfdGrad;
        ctx.shadowColor = glowColor;

        for (let i = 0; i < BAR_COUNT; i++) {
          const val = state.bins[i];
          const barH = Math.max(2, val * (h - 6));
          const x = i * (barW + gap);
          const y = h - barH;
          ctx.shadowBlur = val > 0.04 ? 8 : 0;
          ctx.globalAlpha = 0.25 + 0.75 * Math.min(1, val * 1.4);
          ctx.fillRect(x, y, barW, barH);

          // Classic peak-hold cap
          const peakVal = state.peaks[i];
          if (peakVal > 0.03) {
            const peakY = Math.max(0, h - peakVal * (h - 6) - 3);
            ctx.fillStyle = peakVal > 0.74 ? hotRedOrange : midGold;
            ctx.shadowBlur = 7;
            ctx.globalAlpha = Math.min(1, peakVal * 2.2);
            ctx.fillRect(x, peakY, barW, 2);
            ctx.fillStyle = vfdGrad;
          }
        }
        ctx.shadowBlur = 0;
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
        ctx.lineWidth = 2;
        ctx.shadowColor = glowColor;
        ctx.shadowBlur = state.amplitude > 0.04 ? 10 : 0;
        ctx.stroke();
        ctx.shadowBlur = 0;
      } else {
        const colW = w / BAR_COUNT;
        const rowH = h / DOT_ROWS;
        const radius = Math.min(colW, rowH) * 0.26;
        ctx.shadowColor = glowColor;

        for (let i = 0; i < BAR_COUNT; i++) {
          const litRows = Math.round(state.bins[i] * DOT_ROWS);
          const peakRow = state.peaks[i] > 0.04
            ? Math.min(DOT_ROWS - 1, Math.max(0, Math.round(state.peaks[i] * DOT_ROWS) - 1))
            : -1;

          for (let r = 0; r < DOT_ROWS; r++) {
            const isLit = r < litRows;
            const isPeak = r === peakRow && peakRow >= litRows;
            const active = isLit || isPeak;
            const cx = i * colW + colW * 0.5;
            const cy = h - (r * rowH + rowH * 0.5);

            let dotColor = deepAmber;
            if (r >= DOT_ROWS - 2) dotColor = hotRedOrange;
            else if (r >= 2) dotColor = midGold;

            ctx.beginPath();
            ctx.arc(cx, cy, radius, 0, Math.PI * 2);
            ctx.fillStyle = dotColor;
            ctx.shadowBlur = active ? 8 : 0;
            ctx.globalAlpha = isPeak ? 0.95 : isLit ? 0.92 : 0.09;
            ctx.fill();
          }
        }
        ctx.shadowBlur = 0;
        ctx.globalAlpha = 1;
      }
    }

    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
}

window.addEventListener("DOMContentLoaded", setupUI);
