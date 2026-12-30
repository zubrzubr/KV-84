# KV-84 — macOS Retro Audio Visualizer

## Stack & Architecture
- **Framework:** Tauri v2 (`src-tauri/`)
- **Frontend:** Vanilla HTML/CSS/TypeScript + Vite (`src/`, package manager: `pnpm`)
- **Backend:** Rust (`src-tauri/src/`)
- **Window:** Frameless, transparent, fixed size `680x340` (`decorations: false`, `transparent: true`). Do NOT modify `src-tauri/tauri.conf.json` without asking.

## Design System (Scandinavian Retro Hardware)
- **Aesthetic:** 1980s Scandinavian Hi-Fi (Bang & Olufsen) / Teenage Engineering OP-1.
- **Themes:**
  - *Dark Hi-Fi (default):* brushed dark aluminum (`#1e1e1e`–`#2a2a2a`), warm amber-orange LED (`#ff9f1c` / `#ff6b00`), recessed dark glass screen (`#0d0c0a`).
  - *Light OP-1 (optional toggle):* matte light grey anodized aluminum (`#e5e5e5`), colorful rotary encoders (blue, orange, white, green), deep black OLED screen (`#09090b`).
- **Layout:** Ultra-clean grid, 1px hairline borders, subtle inner/outer shadows, monospaced crisp typography (`JetBrains Mono` or system monospace).
- **Controls:** Make the top chassis bar draggable via `data-tauri-drag-region`. Include a minimal close button and mode switches (`WAVE`, `BARS`, `DOTS`).

## Development Rules
- Prefer zero extra npm dependencies; use native HTML5 `<canvas>` and CSS.
- Keep `requestAnimationFrame` loops clean and performant (target 60+ FPS).
- Always keep UI and Rust backend decoupled: use Tauri events/channels for real-time audio data later.
- After making changes, verify there are no TypeScript/Vite build errors (`pnpm build`) or Rust compilation errors (`cargo check` in `src-tauri`).