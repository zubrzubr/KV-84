import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit

@_silgen_name("kv84_on_audio_samples")
func kv84_on_audio_samples(_ ptr: UnsafePointer<Float>, _ len: Int32, _ sampleRate: Double)

@_silgen_name("kv84_on_capture_status")
func kv84_on_capture_status(_ status: Int32)

final class AudioCaptureManager: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    static let shared = AudioCaptureManager()

    private let queue = DispatchQueue(label: "com.maxzubr.kv-84.audio-capture", qos: .userInteractive)
    private var stream: SCStream?
    private var isRunning = false

    func start() {
        queue.async { [weak self] in
            guard let self = self, !self.isRunning else { return }
            self.isRunning = true

            SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { [weak self] content, error in
                guard let self = self else { return }
                if let error {
                    fputs("[kv-84] ScreenCaptureKit unavailable (grant Screen Recording permission in System Settings -> Privacy & Security -> Screen Recording): \(error.localizedDescription)\n", stderr)
                    kv84_on_capture_status(0)
                    self.queue.async { self.isRunning = false }
                    return
                }

                guard let display = content?.displays.first else {
                    fputs("[kv-84] ScreenCaptureKit: no display found\n", stderr)
                    kv84_on_capture_status(0)
                    self.queue.async { self.isRunning = false }
                    return
                }

                let filter = SCContentFilter(
                    display: display,
                    excludingApplications: [],
                    exceptingWindows: []
                )

                let config = SCStreamConfiguration()
                config.capturesAudio = true
                config.excludesCurrentProcessAudio = true
                config.sampleRate = 48000
                config.channelCount = 1
                config.width = 2
                config.height = 2
                config.minimumFrameInterval = CMTime(value: 1, timescale: 1)

                let stream = SCStream(filter: filter, configuration: config, delegate: self)
                do {
                    try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: self.queue)
                } catch {
                    fputs("[kv-84] SCStream addStreamOutput failed: \(error.localizedDescription)\n", stderr)
                    kv84_on_capture_status(0)
                    self.queue.async { self.isRunning = false }
                    return
                }

                stream.startCapture { [weak self] startError in
                    guard let self = self else { return }
                    if let startError {
                        fputs("[kv-84] SCStream startCapture failed: \(startError.localizedDescription)\n", stderr)
                        kv84_on_capture_status(0)
                        self.queue.async { self.isRunning = false }
                        return
                    }
                    self.queue.async {
                        self.stream = stream
                    }
                    kv84_on_capture_status(1)
                }
            }
        }
    }

    func stop() {
        queue.async { [weak self] in
            guard let self = self else { return }
            let currentStream = self.stream
            self.stream = nil
            self.isRunning = false
            kv84_on_capture_status(0)
            currentStream?.stopCapture { _ in }
        }
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: Error) {
        fputs("[kv-84] SCStream stopped with error: \(error.localizedDescription)\n", stderr)
        kv84_on_capture_status(0)
        queue.async { [weak self] in
            self?.stream = nil
            self?.isRunning = false
        }
    }

    nonisolated func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .audio else { return }
        guard CMSampleBufferDataIsReady(sampleBuffer) else { return }

        var sampleRate: Double = 48000.0
        if let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
           let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc) {
            sampleRate = asbd.pointee.mSampleRate
            let isFloat = (asbd.pointee.mFormatFlags & kAudioFormatFlagIsFloat) != 0
            if !isFloat || asbd.pointee.mBitsPerChannel != 32 {
                return
            }
        }

        var blockBuffer: CMBlockBuffer?
        var audioBufferList = AudioBufferList()
        let ablSize = MemoryLayout<AudioBufferList>.size

        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: &audioBufferList,
            bufferListSize: ablSize,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: &blockBuffer
        )

        guard status == noErr else { return }

        let buffers = UnsafeMutableAudioBufferListPointer(&audioBufferList)
        guard let first = buffers.first,
              let data = first.mData,
              first.mDataByteSize >= 4 else {
            return
        }

        let sampleCount = Int(first.mDataByteSize) / MemoryLayout<Float>.size
        let floatPtr = data.assumingMemoryBound(to: Float.self)
        kv84_on_audio_samples(floatPtr, Int32(sampleCount), sampleRate)
    }
}

@_cdecl("kv84_start_audio_capture")
public func kv84_start_audio_capture() {
    AudioCaptureManager.shared.start()
}

@_cdecl("kv84_stop_audio_capture")
public func kv84_stop_audio_capture() {
    AudioCaptureManager.shared.stop()
}
