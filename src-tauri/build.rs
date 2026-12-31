use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=swift/AudioCapture.swift");

        let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR not set"));
        let lib_path = out_dir.join("libAudioCapture.a");
        let module_cache = out_dir.join("swift-module-cache");
        let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_else(|_| "aarch64".to_string());
        let swift_target = if target_arch == "x86_64" {
            "x86_64-apple-macosx13.0"
        } else {
            "arm64-apple-macosx13.0"
        };

        let status = Command::new("swiftc")
            .args([
                "-O",
                "-target",
                swift_target,
                "-parse-as-library",
                "-emit-library",
                "-static",
                "-module-name",
                "AudioCapture",
                "-module-cache-path",
            ])
            .arg(&module_cache)
            .args(["swift/AudioCapture.swift", "-o"])
            .arg(&lib_path)
            .status()
            .expect("failed to execute swiftc");

        if !status.success() {
            panic!("swiftc failed compiling swift/AudioCapture.swift");
        }

        println!("cargo:rustc-link-search=native={}", out_dir.display());
        println!("cargo:rustc-link-lib=static=AudioCapture");
        println!("cargo:rustc-link-search=native=/usr/lib/swift");
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
        println!("cargo:rustc-link-lib=framework=ScreenCaptureKit");
        println!("cargo:rustc-link-lib=framework=CoreMedia");
        println!("cargo:rustc-link-lib=framework=CoreGraphics");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }

    tauri_build::build()
}
