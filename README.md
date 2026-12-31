# KV-84

![KV-84 Demo](./demo.gif)

A macOS retro audio visualizer and Apple Music monitor built with **Tauri v2**, **Rust**, and **Vanilla TypeScript + HTML5 Canvas**, inspired by 1980s Scandinavian Hi-Fi decks and Teenage Engineering hardware.

## Features

- **Real-Time System Audio FFT:** Captures live macOS system audio via `ScreenCaptureKit` (native Swift FFI bridge, no virtual audio drivers required) and computes 32 logarithmic frequency bands (`20 Hz - 16 kHz`) with `rustfft` and a Hann window at ~60 FPS.
- **Four Visualizer Modes:**
  - `BARS` - Segmented VFD spectrum bars with lingering peak-hold caps.
  - `WAVE` - Smoothed CRT oscilloscope beam with center graticule.
  - `DOTS` - Multi-layer LED dot-matrix grid with phosphor halo and peak caps.
  - `VU` - Dual analog L/R meters with calibrated scales (`-20` to `+3 dB`), warm bulb backlight, and spring-damper needle physics.
- **Apple Music Integration:** Displays track title, artist, 1-bit Bayer-dithered album artwork (with cassette fallback), `CLIP` LED, and fixed-width L/R dB readout. Includes transport controls (`|<`, `▶ / ❚❚`, `>|`), scrubbable progress bar, and a `LIST` playlist drawer with `SHF` shuffle toggle.
- **Synced Lyrics (`LYR`):** Fetches `[mm:ss.xx]` LRC lyrics asynchronously from [LRCLIB](https://lrclib.net) with per-track caching and responsive karaoke sizing.
- **Hardware Themes & Phosphors (`SYS`):** Switch between `DARK` and `FIELD` chassis themes and 6 phosphor presets (`AMBER`, `P31`, `ICE`, `RUBY`, `UV`, `MONO`), with CRT power-on warm-up animation and `localStorage` persistence.
- **Standby Mode & Click SFX:** Crossfades into a VFD `HH:MM:SS` clock and breathing oscilloscope line after 60s of inactivity (or double-click the `PAUSED`/`STOPPED` badge). Optional Web Audio API mechanical switch/transport SFX (`OFF` by default).
- **Tape Strip Mode, Menu Bar Tray & Global Shortcuts:**
  - Double-click the top bar (or click `▬`) to collapse into a `70px` horizontal Tape Strip with spinning micro reels and mini-spectrum.
  - `PIN` toggle for Always on Top, hide-to-tray close button (`×`), and macOS menu bar tray controls.
  - Global shortcuts: `Cmd+Shift+K` (Show/Hide), `Cmd+Shift+Space` (Play/Pause), `Cmd+Shift+Left` / `Cmd+Shift+Right` (Previous/Next track).

## Installation (macOS)

1. Download the `.dmg` from [GitHub Releases](../../releases) and drag `kv-84.app` into `/Applications`.
2. Because the build is unsigned, macOS Gatekeeper may show `"kv-84" is damaged and can't be opened` on first launch. Clear the browser quarantine flag in Terminal:

```sh
xattr -cr /Applications/kv-84.app
```

## macOS Permissions

- **Screen Recording** (*System Settings -> Privacy & Security -> Screen Recording*): Required for live `ScreenCaptureKit` system audio capture. Falls back gracefully if not granted.
- **Automation (Music)** (*System Settings -> Privacy & Security -> Automation*): Required for polling Apple Music metadata, artwork, playlists, and playback controls.

## Development

```sh
# Install frontend dependencies
pnpm install

# Run in development mode
pnpm tauri dev

# Typecheck & build frontend
pnpm build

# Run frontend unit tests
pnpm test

# Run Rust unit tests
cd src-tauri && cargo test
```
