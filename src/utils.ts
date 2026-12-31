export type PlayerState = "playing" | "paused" | "stopped";

export interface LyricLine {
  time: number;
  text: string;
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function normalizeState(raw: string): PlayerState {
  const s = raw.trim().toLowerCase();
  if (s === "playing" || s === "paused" || s === "stopped") return s;
  return "stopped";
}

export function formatDb(level: number): string {
  if (!Number.isFinite(level) || level <= 0.012) return "-∞";
  const db = Math.min(3.0, Math.max(-36.0, 20 * Math.log10(level / 0.76)));
  const sign = db >= 0 ? "+" : "";
  return `${sign}${db.toFixed(1)}`;
}

export function stepSpringNeedle(needle: { pos: number; vel: number }, target: number, dt: number): void {
  const stiffness = 195;
  const damping = 16;
  const accel = stiffness * (target - needle.pos) - damping * needle.vel;
  needle.vel += accel * dt;
  needle.pos = Math.min(1.06, Math.max(0, needle.pos + needle.vel * dt));
}

export function findActiveLyricIndex(lines: LyricLine[], currentPos: number): number {
  let activeIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time <= currentPos + 0.15) {
      activeIdx = i;
    } else {
      break;
    }
  }
  return activeIdx;
}
