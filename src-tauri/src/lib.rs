use rustfft::{num_complex::Complex, FftPlanner};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering as CmpOrdering;
use std::collections::HashMap;
use std::f32::consts::PI;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;
use tauri::image::Image;
use tauri::ipc::Channel;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, RunEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const FFT_SIZE: usize = 2048;
const BAND_COUNT: usize = 32;
const MIN_FREQ: f32 = 20.0;
const MAX_FREQ: f32 = 16_000.0;

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn kv84_start_audio_capture();
}

struct RingState {
    buf: Vec<f32>,
    write_pos: usize,
    sample_rate: f64,
}

struct AudioEngine {
    ring: Mutex<RingState>,
    capturing: AtomicBool,
    permission_denied: AtomicBool,
    channel: Mutex<Option<Channel<SpectrumPayload>>>,
}

impl AudioEngine {
    fn new() -> Self {
        Self {
            ring: Mutex::new(RingState {
                buf: vec![0.0; FFT_SIZE],
                write_pos: 0,
                sample_rate: 48_000.0,
            }),
            capturing: AtomicBool::new(false),
            permission_denied: AtomicBool::new(false),
            channel: Mutex::new(None),
        }
    }
}

static AUDIO_ENGINE: OnceLock<Arc<AudioEngine>> = OnceLock::new();

fn audio_engine() -> &'static Arc<AudioEngine> {
    AUDIO_ENGINE.get_or_init(|| Arc::new(AudioEngine::new()))
}

#[unsafe(no_mangle)]
pub extern "C" fn kv84_on_audio_samples(ptr: *const f32, len: i32, sample_rate: f64) {
    if ptr.is_null() || len <= 0 {
        return;
    }
    let samples = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
    let engine = audio_engine();
    if let Ok(mut guard) = engine.ring.lock() {
        if sample_rate.is_finite() && sample_rate > 8_000.0 {
            guard.sample_rate = sample_rate;
        }
        let mut pos = guard.write_pos;
        for &s in samples {
            guard.buf[pos] = if s.is_finite() { s } else { 0.0 };
            pos = (pos + 1) % FFT_SIZE;
        }
        guard.write_pos = pos;
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn kv84_on_capture_status(status: i32) {
    let engine = audio_engine();
    let active = status == 1;
    engine.capturing.store(active, Ordering::Relaxed);
    engine.permission_denied.store(!active, Ordering::Relaxed);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LyricLine {
    time: f64,
    text: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LyricsUpdate {
    track_key: String,
    lines: Vec<LyricLine>,
    plain_lyrics: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ArtworkUpdate {
    track_key: String,
    data_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LrcLibResponse {
    synced_lyrics: Option<String>,
    plain_lyrics: Option<String>,
}

static LYRICS_CACHE: OnceLock<Mutex<HashMap<String, LyricsUpdate>>> = OnceLock::new();
static ARTWORK_CACHE: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();
static CURRENT_TRACK_KEY: OnceLock<Mutex<String>> = OnceLock::new();

fn lyrics_cache() -> &'static Mutex<HashMap<String, LyricsUpdate>> {
    LYRICS_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn artwork_cache() -> &'static Mutex<HashMap<String, Option<String>>> {
    ARTWORK_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn current_track_key() -> &'static Mutex<String> {
    CURRENT_TRACK_KEY.get_or_init(|| Mutex::new(String::new()))
}

fn parse_lrc(raw: &str) -> Vec<LyricLine> {
    let mut lines = Vec::new();
    for line in raw.lines() {
        let mut rest = line.trim();
        let mut timestamps = Vec::new();

        while rest.starts_with('[') {
            let Some(close_idx) = rest.find(']') else {
                break;
            };
            let tag = &rest[1..close_idx];
            if let Some((mm_str, ss_str)) = tag.split_once(':') {
                if let (Ok(mm), Ok(ss)) = (mm_str.trim().parse::<u64>(), ss_str.trim().parse::<f64>()) {
                    if ss.is_finite() && ss >= 0.0 {
                        timestamps.push(mm as f64 * 60.0 + ss);
                        rest = rest[close_idx + 1..].trim_start();
                        continue;
                    }
                }
            }
            break;
        }

        let text = rest.trim();
        if !timestamps.is_empty() && !text.is_empty() {
            for time in timestamps {
                lines.push(LyricLine {
                    time,
                    text: text.to_string(),
                });
            }
        }
    }

    lines.sort_by(|a, b| a.time.partial_cmp(&b.time).unwrap_or(CmpOrdering::Equal));
    lines
}

fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = if chunk.len() > 1 { chunk[1] as usize } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as usize } else { 0 };
        out.push(TABLE[(b0 >> 2) & 0x3F] as char);
        out.push(TABLE[((b0 << 4) | (b1 >> 4)) & 0x3F] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((b1 << 2) | (b2 >> 6)) & 0x3F] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[b2 & 0x3F] as char
        } else {
            '='
        });
    }
    out
}

const ARTWORK_SCRIPT: &str = r#"
if application "Music" is not running then
    return "NONE"
end if
tell application "Music"
    try
        if (count of artworks of current track) > 0 then
            set artData to raw data of artwork 1 of current track
            set outFile to open for access POSIX file "/tmp/kv84-artwork.dat" with write permission
            set eof of outFile to 0
            write artData to outFile
            close access outFile
            return "OK"
        end if
    on error
        try
            close access POSIX file "/tmp/kv84-artwork.dat"
        end try
    end try
end tell
return "NONE"
"#;

fn extract_artwork_data_url() -> Option<String> {
    let output = Command::new("osascript")
        .arg("-e")
        .arg(ARTWORK_SCRIPT)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    if stdout.trim() != "OK" {
        return None;
    }
    let bytes = std::fs::read("/tmp/kv84-artwork.dat").ok()?;
    if bytes.is_empty() {
        return None;
    }
    let mime = if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        "image/png"
    } else {
        "image/jpeg"
    };
    Some(format!("data:{mime};base64,{}", base64_encode(&bytes)))
}

fn spawn_artwork_fetch(app: &tauri::AppHandle, track_key: String) {
    if track_key.is_empty() {
        let _ = app.emit(
            "artwork-update",
            ArtworkUpdate {
                track_key: String::new(),
                data_url: None,
            },
        );
        return;
    }

    if let Ok(cache) = artwork_cache().lock() {
        if let Some(cached) = cache.get(&track_key) {
            let _ = app.emit(
                "artwork-update",
                ArtworkUpdate {
                    track_key,
                    data_url: cached.clone(),
                },
            );
            return;
        }
    }

    let app_handle = app.clone();
    thread::spawn(move || {
        let data_url = extract_artwork_data_url();
        if let Ok(mut cache) = artwork_cache().lock() {
            if cache.len() >= 50 {
                cache.clear();
            }
            cache.insert(track_key.clone(), data_url.clone());
        }
        let still_current = current_track_key()
            .lock()
            .map(|g| *g == track_key)
            .unwrap_or(false);
        if still_current {
            let _ = app_handle.emit(
                "artwork-update",
                ArtworkUpdate {
                    track_key,
                    data_url,
                },
            );
        }
    });
}

fn handle_track_lyrics(app: &tauri::AppHandle, music: &MusicUpdate) {
    let track_key = if music.player_state == "stopped" || music.track_name.is_empty() {
        String::new()
    } else {
        format!("{}::{}", music.artist.trim(), music.track_name.trim())
    };

    let changed = if let Ok(mut guard) = current_track_key().lock() {
        if *guard == track_key {
            false
        } else {
            *guard = track_key.clone();
            true
        }
    } else {
        false
    };

    if !changed {
        return;
    }

    spawn_artwork_fetch(app, track_key.clone());

    if track_key.is_empty() {
        let _ = app.emit(
            "lyrics-update",
            LyricsUpdate {
                track_key: String::new(),
                lines: Vec::new(),
                plain_lyrics: None,
            },
        );
        return;
    }

    if let Ok(cache) = lyrics_cache().lock() {
        if let Some(cached) = cache.get(&track_key) {
            let _ = app.emit("lyrics-update", cached.clone());
            return;
        }
    }

    let app_handle = app.clone();
    let artist = music.artist.trim().to_string();
    let track_name = music.track_name.trim().to_string();
    let duration = music.duration;

    tauri::async_runtime::spawn(async move {
        let mut update = LyricsUpdate {
            track_key: track_key.clone(),
            lines: Vec::new(),
            plain_lyrics: None,
        };

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .user_agent("kv-84/0.0.1")
            .build();

        if let Ok(client) = client {
            let mut url = format!(
                "https://lrclib.net/api/get?artist_name={}&track_name={}",
                url_encode(&artist),
                url_encode(&track_name)
            );
            if duration.is_finite() && duration > 0.0 {
                url.push_str(&format!("&duration={}", duration.round() as u64));
            }

            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    if let Ok(data) = resp.json::<LrcLibResponse>().await {
                        if let Some(synced) = data.synced_lyrics {
                            update.lines = parse_lrc(&synced);
                        }
                        update.plain_lyrics = data
                            .plain_lyrics
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());
                    }
                }
            }
        }

        if let Ok(mut cache) = lyrics_cache().lock() {
            if cache.len() >= 100 {
                cache.clear();
            }
            cache.insert(track_key.clone(), update.clone());
        }

        let still_current = current_track_key()
            .lock()
            .map(|g| *g == track_key)
            .unwrap_or(false);

        if still_current {
            let _ = app_handle.emit("lyrics-update", update);
        }
    });
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SpectrumPayload {
    active: bool,
    permission_denied: bool,
    bands: [f32; BAND_COUNT],
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MusicUpdate {
    track_name: String,
    artist: String,
    album: String,
    duration: f64,
    position: f64,
    player_state: String,
}

impl Default for MusicUpdate {
    fn default() -> Self {
        Self {
            track_name: String::new(),
            artist: String::new(),
            album: String::new(),
            duration: 0.0,
            position: 0.0,
            player_state: "stopped".to_string(),
        }
    }
}

const APPLE_MUSIC_SCRIPT: &str = r#"
set sep to character id 30
if application "Music" is not running then
    return "stopped" & sep & "" & sep & "" & sep & "" & sep & "0" & sep & "0"
end if
tell application "Music"
    set theState to "stopped"
    try
        set theState to (player state as string)
    end try
    if theState is "stopped" then
        return "stopped" & sep & "" & sep & "" & sep & "" & sep & "0" & sep & "0"
    end if
    set theName to ""
    set theArtist to ""
    set theAlbum to ""
    set theDur to 0
    set thePos to 0
    try
        set theName to (name of current track as string)
    end try
    try
        set theArtist to (artist of current track as string)
    end try
    try
        set theAlbum to (album of current track as string)
    end try
    try
        set theDur to (duration of current track as number)
    end try
    try
        set thePos to (player position as number)
    end try
    return theState & sep & theName & sep & theArtist & sep & theAlbum & sep & (theDur as string) & sep & (thePos as string)
end tell
"#;

fn parse_f64_lossy(raw: &str) -> f64 {
    let normalized = raw.trim().replace(',', ".");
    match normalized.parse::<f64>() {
        Ok(v) if v.is_finite() && v >= 0.0 => v,
        _ => 0.0,
    }
}

fn poll_apple_music() -> MusicUpdate {
    let output = match Command::new("osascript")
        .arg("-e")
        .arg(APPLE_MUSIC_SCRIPT)
        .output()
    {
        Ok(out) if out.status.success() => out,
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            eprintln!("osascript failed ({}): {}", out.status, stderr.trim());
            return MusicUpdate::default();
        }
        Err(err) => {
            eprintln!("failed to spawn osascript: {err}");
            return MusicUpdate::default();
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout.trim_end_matches(&['\r', '\n'][..]);
    let parts: Vec<&str> = trimmed.split('\x1e').collect();
    if parts.len() < 6 {
        return MusicUpdate::default();
    }

    let raw_state = parts[0].trim().to_lowercase();
    let player_state = match raw_state.as_str() {
        "playing" | "paused" | "stopped" => raw_state,
        _ => "stopped".to_string(),
    };

    MusicUpdate {
        track_name: parts[1].trim().to_string(),
        artist: parts[2].trim().to_string(),
        album: parts[3].trim().to_string(),
        duration: parse_f64_lossy(parts[4]),
        position: parse_f64_lossy(parts[5]),
        player_state,
    }
}

fn run_music_script(script: &str) -> Result<(), String> {
    let output = Command::new("osascript")
        .arg("-e")
        .arg(script)
        .output()
        .map_err(|e| format!("failed to run osascript: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(stderr.trim().to_string());
    }
    Ok(())
}

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[tauri::command]
fn start_spectrum_stream(channel: Channel<SpectrumPayload>) {
    let engine = audio_engine();
    if let Ok(mut guard) = engine.channel.lock() {
        *guard = Some(channel);
    }
}

#[tauri::command]
fn music_play_pause(app: tauri::AppHandle) -> Result<(), String> {
    run_music_script(r#"tell application "Music" to playpause"#)?;
    let _ = app.emit("music-update", poll_apple_music());
    Ok(())
}

#[tauri::command]
fn music_next(app: tauri::AppHandle) -> Result<(), String> {
    run_music_script(r#"tell application "Music" to next track"#)?;
    let _ = app.emit("music-update", poll_apple_music());
    Ok(())
}

#[tauri::command]
fn music_prev(app: tauri::AppHandle) -> Result<(), String> {
    run_music_script(r#"tell application "Music" to previous track"#)?;
    let _ = app.emit("music-update", poll_apple_music());
    Ok(())
}

#[tauri::command]
fn music_seek(app: tauri::AppHandle, position: f64) -> Result<(), String> {
    let clamped = if position.is_finite() && position >= 0.0 {
        position
    } else {
        0.0
    };
    let script = format!(r#"tell application "Music" to set player position to {clamped:.2}"#);
    run_music_script(&script)?;
    let _ = app.emit("music-update", poll_apple_music());
    Ok(())
}

const PLAYLISTS_SCRIPT: &str = r#"
set sep to character id 30
if application "Music" is not running then
    return ""
end if
tell application "Music"
    set namesList to name of every user playlist
    set outText to ""
    repeat with n in namesList
        if outText is not "" then
            set outText to outText & sep
        end if
        set outText to outText & (n as string)
    end repeat
    return outText
end tell
"#;

#[tauri::command]
fn music_get_playlists() -> Result<Vec<String>, String> {
    let output = Command::new("osascript")
        .arg("-e")
        .arg(PLAYLISTS_SCRIPT)
        .output()
        .map_err(|e| format!("failed to run osascript: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(stderr.trim().to_string());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout.trim_end_matches(&['\r', '\n'][..]);
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let playlists = trimmed
        .split('\x1e')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    Ok(playlists)
}

#[tauri::command]
fn music_play_playlist(app: tauri::AppHandle, name: String) -> Result<(), String> {
    let escaped = name.replace('\\', "\\\\").replace('"', "\\\"");
    let script = format!(r#"tell application "Music" to play user playlist "{escaped}""#);
    run_music_script(&script)?;
    let _ = app.emit("music-update", poll_apple_music());
    Ok(())
}

#[tauri::command]
fn music_toggle_shuffle() -> Result<bool, String> {
    let output = Command::new("osascript")
        .arg("-e")
        .arg(
            r#"tell application "Music"
    set shuffle enabled to not shuffle enabled
    return shuffle enabled as string
end tell"#,
        )
        .output()
        .map_err(|e| format!("failed to run osascript: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(stderr.trim().to_string());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(stdout.trim().eq_ignore_ascii_case("true"))
}

fn spawn_fft_loop() {
    thread::spawn(|| {
        let engine = audio_engine().clone();
        let mut planner = FftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(FFT_SIZE);

        let hann: Vec<f32> = (0..FFT_SIZE)
            .map(|i| 0.5 * (1.0 - (2.0 * PI * i as f32 / (FFT_SIZE - 1) as f32).cos()))
            .collect();

        let mut fft_buf = vec![Complex::new(0.0f32, 0.0f32); FFT_SIZE];
        let mut smoothed = [0.0f32; BAND_COUNT];
        let half_bins = FFT_SIZE / 2;
        let mut sent_idle_zero = false;
        let mut last_permission_denied = false;

        loop {
            let active = engine.capturing.load(Ordering::Relaxed);
            let permission_denied = engine.permission_denied.load(Ordering::Relaxed);

            if active {
                sent_idle_zero = false;
                last_permission_denied = permission_denied;
                let sample_rate = if let Ok(guard) = engine.ring.lock() {
                    let pos = guard.write_pos;
                    for i in 0..FFT_SIZE {
                        let sample = guard.buf[(pos + i) % FFT_SIZE];
                        fft_buf[i] = Complex::new(sample * hann[i], 0.0);
                    }
                    guard.sample_rate as f32
                } else {
                    48_000.0
                };

                fft.process(&mut fft_buf);

                let bin_hz = sample_rate / FFT_SIZE as f32;
                let norm_scale = FFT_SIZE as f32 * 0.5;

                for b in 0..BAND_COUNT {
                    let t0 = b as f32 / BAND_COUNT as f32;
                    let t1 = (b + 1) as f32 / BAND_COUNT as f32;
                    let f_low = MIN_FREQ * (MAX_FREQ / MIN_FREQ).powf(t0);
                    let f_high = MIN_FREQ * (MAX_FREQ / MIN_FREQ).powf(t1);

                    let bin_low = ((f_low / bin_hz).floor() as usize).clamp(1, half_bins - 1);
                    let bin_high = ((f_high / bin_hz).ceil() as usize).clamp(bin_low, half_bins - 1);

                    let mut peak_mag = 0.0f32;
                    for idx in bin_low..=bin_high {
                        let mag = fft_buf[idx].norm() / norm_scale;
                        if mag > peak_mag {
                            peak_mag = mag;
                        }
                    }

                    let db = 20.0 * (peak_mag + 1e-6).log10();
                    let target = ((db + 65.0) / 53.0).clamp(0.0, 1.0);

                    if target > smoothed[b] {
                        smoothed[b] += (target - smoothed[b]) * 0.65;
                    } else {
                        smoothed[b] += (target - smoothed[b]) * 0.16;
                    }
                }
            } else {
                let mut any_non_zero = false;
                for b in 0..BAND_COUNT {
                    smoothed[b] *= 0.85;
                    if smoothed[b] < 0.002 {
                        smoothed[b] = 0.0;
                    } else {
                        any_non_zero = true;
                    }
                }
                if !any_non_zero && sent_idle_zero && permission_denied == last_permission_denied {
                    thread::sleep(Duration::from_millis(100));
                    continue;
                }
                if !any_non_zero {
                    sent_idle_zero = true;
                    last_permission_denied = permission_denied;
                }
            }

            if let Ok(guard) = engine.channel.lock() {
                if let Some(ch) = guard.as_ref() {
                    let _ = ch.send(SpectrumPayload {
                        active,
                        permission_denied,
                        bands: smoothed,
                    });
                }
            }

            thread::sleep(Duration::from_millis(16));
        }
    });
}

fn build_tray_icon() -> Image<'static> {
    const SIZE: usize = 18;
    let mut rgba = vec![0u8; SIZE * SIZE * 4];
    // Minimalist 4-bar equalizer template icon (black alpha mask for macOS template tinting)
    let bars: [(usize, usize, usize); 4] = [
        (3, 8, 14),
        (6, 4, 14),
        (10, 6, 14),
        (13, 9, 14),
    ];
    for (x_start, y_top, y_bot) in bars {
        for x in x_start..(x_start + 2) {
            for y in y_top..=y_bot {
                let idx = (y * SIZE + x) * 4;
                rgba[idx + 3] = 255;
            }
        }
    }
    Image::new_owned(rgba, SIZE as u32, SIZE as u32)
}

fn toggle_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(true);
        if visible {
            let _ = win.hide();
        } else {
            let _ = win.show();
            let _ = win.set_focus();
            let app_handle = app.clone();
            thread::spawn(move || {
                let payload = poll_apple_music();
                handle_track_lyrics(&app_handle, &payload);
                let _ = app_handle.emit("music-update", payload);
            });
        }
    }
}

fn trigger_music_action(app: &tauri::AppHandle, script: &'static str) {
    let app_handle = app.clone();
    thread::spawn(move || {
        if let Err(err) = run_music_script(script) {
            eprintln!("music shortcut action failed: {err}");
        }
        let _ = app_handle.emit("music-update", poll_apple_music());
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let sc_toggle = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyK);
    let sc_play_pause = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::Space);
    let sc_next = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::ArrowRight);
    let sc_prev = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::ArrowLeft);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    if shortcut == &sc_toggle {
                        toggle_main_window(app);
                    } else if shortcut == &sc_play_pause {
                        trigger_music_action(app, r#"tell application "Music" to playpause"#);
                    } else if shortcut == &sc_next {
                        trigger_music_action(app, r#"tell application "Music" to next track"#);
                    } else if shortcut == &sc_prev {
                        trigger_music_action(app, r#"tell application "Music" to previous track"#);
                    }
                })
                .build(),
        )
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            unsafe {
                kv84_start_audio_capture();
            }

            spawn_fft_loop();

            // System Tray Menu
            let show_hide = MenuItem::with_id(app, "show_hide", "Show / Hide KV-84", true, None::<&str>)?;
            let play_pause = MenuItem::with_id(app, "play_pause", "Play / Pause", true, None::<&str>)?;
            let next_track = MenuItem::with_id(app, "next", "Next Track", true, None::<&str>)?;
            let prev_track = MenuItem::with_id(app, "prev", "Previous Track", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_hide, &play_pause, &next_track, &prev_track, &sep, &quit])?;

            TrayIconBuilder::new()
                .icon_templated(build_tray_icon())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                })
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show_hide" => toggle_main_window(app),
                    "play_pause" => trigger_music_action(app, r#"tell application "Music" to playpause"#),
                    "next" => trigger_music_action(app, r#"tell application "Music" to next track"#),
                    "prev" => trigger_music_action(app, r#"tell application "Music" to previous track"#),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            // Register global shortcuts (log gracefully if already bound by another app)
            let gs = app.global_shortcut();
            for (name, sc) in [
                ("Cmd+Shift+K", sc_toggle),
                ("Cmd+Shift+Space", sc_play_pause),
                ("Cmd+Shift+Right", sc_next),
                ("Cmd+Shift+Left", sc_prev),
            ] {
                if let Err(err) = gs.register(sc) {
                    eprintln!("[kv-84] Could not register global shortcut {name}: {err}");
                }
            }

            let app_handle = app.handle().clone();
            thread::spawn(move || loop {
                let is_visible = app_handle
                    .get_webview_window("main")
                    .and_then(|w| w.is_visible().ok())
                    .unwrap_or(true);

                if is_visible {
                    let payload = poll_apple_music();
                    handle_track_lyrics(&app_handle, &payload);
                    if let Err(err) = app_handle.emit("music-update", payload) {
                        eprintln!("failed to emit music-update: {err}");
                    }
                }
                thread::sleep(Duration::from_secs(1));
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            greet,
            start_spectrum_stream,
            music_play_pause,
            music_next,
            music_prev,
            music_seek,
            music_get_playlists,
            music_play_playlist,
            music_toggle_shuffle
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            let _ = app_handle.global_shortcut().unregister_all();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_f64_lossy_handles_valid_comma_and_invalid_inputs() {
        assert_eq!(parse_f64_lossy("123.45"), 123.45);
        assert_eq!(parse_f64_lossy(" 42,5 "), 42.5);
        assert_eq!(parse_f64_lossy("-1.0"), 0.0);
        assert_eq!(parse_f64_lossy("missing value"), 0.0);
        assert_eq!(parse_f64_lossy("NaN"), 0.0);
    }

    #[test]
    fn parse_lrc_parses_sorted_and_multi_timestamp_lines() {
        let raw = "[ar:Artist]\n[ti:Track]\n[01:05.50][00:10.00]Chorus\n[00:02.25]Intro\n[00:05.00]\n";
        let lines = parse_lrc(raw);
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0].text, "Intro");
        assert!((lines[0].time - 2.25).abs() < 1e-6);
        assert_eq!(lines[1].text, "Chorus");
        assert!((lines[1].time - 10.0).abs() < 1e-6);
        assert_eq!(lines[2].text, "Chorus");
        assert!((lines[2].time - 65.5).abs() < 1e-6);
    }

    #[test]
    fn url_encode_encodes_spaces_and_utf8() {
        assert_eq!(url_encode("Hello World"), "Hello%20World");
        assert_eq!(url_encode("A&B?C"), "A%26B%3FC");
        assert_eq!(url_encode("Кино"), "%D0%9A%D0%B8%D0%BD%D0%BE");
    }

    #[test]
    fn base64_encode_matches_rfc4648() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn audio_callbacks_handle_null_and_sanitize_samples() {
        kv84_on_audio_samples(std::ptr::null(), 16, 48_000.0);
        let samples = [0.25f32, f32::NAN, -0.5f32];
        kv84_on_audio_samples(samples.as_ptr(), samples.len() as i32, 44_100.0);
        kv84_on_capture_status(1);
        assert!(audio_engine().capturing.load(Ordering::Relaxed));
        kv84_on_capture_status(0);
        assert!(!audio_engine().capturing.load(Ordering::Relaxed));
    }

    #[test]
    fn tray_icon_builds_18x18_rgba_buffer() {
        let icon = build_tray_icon();
        assert_eq!(icon.width(), 18);
        assert_eq!(icon.height(), 18);
        assert_eq!(icon.rgba().len(), 18 * 18 * 4);
        assert!(icon.rgba().iter().any(|&b| b == 255));
    }
}
