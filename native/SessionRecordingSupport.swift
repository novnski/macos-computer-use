import AppKit
import AVFoundation
import CoreMedia
import ScreenCaptureKit
import VideoToolbox

/// A one-shot result filled on ScreenCaptureKit/AVFoundation queues and read on the main thread.
final class RecordingSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Result<Void, Error>?
    func set(_ result: Result<Void, Error>) { lock.lock(); if value == nil { value = result }; lock.unlock() }
    var result: Result<Void, Error>? { lock.lock(); defer { lock.unlock() }; return value }
}

/// Spins the current run loop until `done` or the deadline; returns whether `done` became true.
func recordingWait(_ deadline: Date, _ done: () -> Bool) -> Bool {
    while !done() {
        if Date() >= deadline { return false }
        RunLoop.current.run(until: Date().addingTimeInterval(0.01))
    }
    return true
}

@available(macOS 15.0, *)
final class RecordingOutputObserver: NSObject, SCRecordingOutputDelegate {
    let started = RecordingSignal()
    let finished = RecordingSignal()
    func recordingOutputDidStartRecording(_ recordingOutput: SCRecordingOutput) { started.set(.success(())) }
    func recordingOutput(_ recordingOutput: SCRecordingOutput, didFailWithError error: Error) {
        started.set(.failure(error)); finished.set(.failure(error))
    }
    func recordingOutputDidFinishRecording(_ recordingOutput: SCRecordingOutput) { finished.set(.success(())) }
}
