use serde::Serialize;
use std::process::Command;
use std::thread;
use std::time::Duration;
use tauri::Emitter;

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

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let app_handle = app.handle().clone();
            thread::spawn(move || loop {
                let payload = poll_apple_music();
                if let Err(err) = app_handle.emit("music-update", payload) {
                    eprintln!("failed to emit music-update: {err}");
                }
                thread::sleep(Duration::from_secs(1));
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![greet])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
