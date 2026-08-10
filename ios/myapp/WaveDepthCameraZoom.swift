import AVFoundation
import CoreImage
import React
import UIKit

private final class WaveDepthReaderSession {
  let reader: AVAssetReader
  let output: AVAssetReaderTrackOutput
  let preferredTransform: CGAffineTransform
  let intervalSec: Double
  let maximumTimeSec: Double
  let cacheDirectory: URL
  let imageContext = CIContext(options: [.cacheIntermediates: false])
  var nextRequestedTimeSec = 0.0
  var outputIndex = 0
  var done = false

  init(
    reader: AVAssetReader,
    output: AVAssetReaderTrackOutput,
    preferredTransform: CGAffineTransform,
    intervalSec: Double,
    maximumTimeSec: Double,
    cacheDirectory: URL
  ) {
    self.reader = reader
    self.output = output
    self.preferredTransform = preferredTransform
    self.intervalSec = intervalSec
    self.maximumTimeSec = maximumTimeSec
    self.cacheDirectory = cacheDirectory
  }
}

@objc(WaveDepthCameraZoom)
final class WaveDepthCameraZoom: NSObject {
  private let readerQueue = DispatchQueue(
    label: "com.jeyusong2.wavedepth.video-reader",
    qos: .userInitiated
  )
  private var readerSessions: [String: WaveDepthReaderSession] = [:]

  @objc
  static func requiresMainQueueSetup() -> Bool {
    false
  }

  private func cameraDevice(selectedLens: String? = nil) -> AVCaptureDevice? {
    if let selectedLens, !selectedLens.isEmpty {
      let deviceType = AVCaptureDevice.DeviceType(rawValue: selectedLens)
      if let exact = AVCaptureDevice.default(
        deviceType,
        for: .video,
        position: .back
      ) {
        return exact
      }
    }
    return AVCaptureDevice.default(
      .builtInWideAngleCamera,
      for: .video,
      position: .back
    )
  }

  private func cameraMetadata(_ device: AVCaptureDevice) -> [String: Any] {
    let formatDescription = device.activeFormat.formatDescription
    let dimensions = CMVideoFormatDescriptionGetDimensions(formatDescription)
    let width = max(1, Int(dimensions.width))
    let height = max(1, Int(dimensions.height))
    let fieldOfViewDeg = Double(device.activeFormat.videoFieldOfView)
    let fieldOfViewRad = fieldOfViewDeg * .pi / 180
    let baseFocalPx = fieldOfViewRad > 0
      ? 0.5 * Double(width) / tan(0.5 * fieldOfViewRad)
      : 0
    let zoomFactor = max(1, Double(device.videoZoomFactor))
    let durationSec = CMTimeGetSeconds(device.exposureDuration)
    let frameDurationSec = CMTimeGetSeconds(device.activeVideoMinFrameDuration)

    return [
      "lensType": device.deviceType.rawValue,
      "lensName": device.localizedName,
      "lensUniqueId": device.uniqueID,
      "formatWidth": width,
      "formatHeight": height,
      "fieldOfViewDeg": fieldOfViewDeg,
      "baseFocalPx": baseFocalPx,
      "effectiveFocalPx": baseFocalPx * zoomFactor,
      "principalPointX": Double(width) / 2,
      "principalPointY": Double(height) / 2,
      "zoomFactor": zoomFactor,
      "iso": Double(device.iso),
      "exposureDurationSec": durationSec.isFinite ? durationSec : 0,
      "lensPosition": Double(device.lensPosition),
      "frameRate": frameDurationSec > 0 ? 1 / frameDurationSec : 0,
      "focusLocked": device.focusMode == .locked,
      "exposureLocked": device.exposureMode == .locked || device.exposureMode == .custom,
      "whiteBalanceLocked": device.whiteBalanceMode == .locked,
    ]
  }

  @objc(getZoomInfo:rejecter:)
  func getZoomInfo(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    guard let device = cameraDevice() else {
      resolve([
        "currentZoomFactor": 1.0,
        "maximumZoomFactor": 1.0,
      ])
      return
    }

    let maximumZoomFactor = max(
      1.0,
      Double(device.activeFormat.videoMaxZoomFactor)
    )
    let currentZoomFactor = max(
      1.0,
      min(Double(device.videoZoomFactor), maximumZoomFactor)
    )

    resolve([
      "currentZoomFactor": currentZoomFactor,
      "maximumZoomFactor": maximumZoomFactor,
    ])
  }

  @objc(prepareCapture:targetFps:zoomFactor:resolver:rejecter:)
  func prepareCapture(
    _ selectedLens: String,
    targetFps: NSNumber,
    zoomFactor: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    guard let device = cameraDevice(selectedLens: selectedLens) else {
      reject("camera_unavailable", "The selected rear camera is unavailable", nil)
      return
    }

    do {
      try device.lockForConfiguration()
      defer { device.unlockForConfiguration() }

      // Expo's autofocus="on" performs a focus pass first. Preserve the
      // resulting lens position and prevent focus breathing during a hold.
      if device.isFocusModeSupported(.locked) {
        device.setFocusModeLocked(lensPosition: device.lensPosition)
      }
      if device.isExposureModeSupported(.locked) {
        device.exposureMode = .locked
      }
      if device.isWhiteBalanceModeSupported(.locked) {
        device.whiteBalanceMode = .locked
      }
      device.isSubjectAreaChangeMonitoringEnabled = false

      let requestedZoom = max(1, zoomFactor.doubleValue)
      device.videoZoomFactor = min(
        CGFloat(requestedZoom),
        device.activeFormat.videoMaxZoomFactor
      )

      let requestedFps = max(1, targetFps.doubleValue)
      let supportsRequestedFps = device.activeFormat.videoSupportedFrameRateRanges
        .contains { range in
          requestedFps >= range.minFrameRate && requestedFps <= range.maxFrameRate
        }
      if supportsRequestedFps {
        let frameDuration = CMTime(
          value: 1,
          timescale: CMTimeScale(requestedFps.rounded())
        )
        device.activeVideoMinFrameDuration = frameDuration
        device.activeVideoMaxFrameDuration = frameDuration
      }

      resolve(cameraMetadata(device))
    } catch {
      reject("camera_configuration_failed", error.localizedDescription, error)
    }
  }

  @objc(startVideoReader:intervalMs:maxDurationSec:resolver:rejecter:)
  func startVideoReader(
    _ videoUri: String,
    intervalMs: NSNumber,
    maxDurationSec: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    readerQueue.async { [weak self] in
      guard let self else { return }
      do {
        guard let url = URL(string: videoUri), url.isFileURL else {
          throw NSError(
            domain: "WaveDepthVideoReader",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: "Invalid local video URL"]
          )
        }

        let asset = AVURLAsset(url: url)
        guard let track = asset.tracks(withMediaType: .video).first else {
          throw NSError(
            domain: "WaveDepthVideoReader",
            code: 2,
            userInfo: [NSLocalizedDescriptionKey: "Video track is missing"]
          )
        }
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(
          track: track,
          outputSettings: [
            kCVPixelBufferPixelFormatTypeKey as String:
              kCVPixelFormatType_32BGRA,
          ]
        )
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else {
          throw NSError(
            domain: "WaveDepthVideoReader",
            code: 3,
            userInfo: [NSLocalizedDescriptionKey: "Cannot attach video reader output"]
          )
        }
        reader.add(output)

        let assetDurationSec = CMTimeGetSeconds(asset.duration)
        let requestedMaximumSec = max(0, maxDurationSec.doubleValue)
        let maximumTimeSec = requestedMaximumSec > 0
          ? min(assetDurationSec, requestedMaximumSec)
          : assetDurationSec
        if maximumTimeSec.isFinite && maximumTimeSec > 0 {
          reader.timeRange = CMTimeRange(
            start: .zero,
            duration: CMTime(seconds: maximumTimeSec, preferredTimescale: 600)
          )
        }
        guard reader.startReading() else {
          throw reader.error ?? NSError(
            domain: "WaveDepthVideoReader",
            code: 4,
            userInfo: [NSLocalizedDescriptionKey: "Video reader could not start"]
          )
        }

        let sessionId = UUID().uuidString
        let cacheDirectory = FileManager.default.temporaryDirectory
          .appendingPathComponent("WaveDepthFrames-\(sessionId)", isDirectory: true)
        try FileManager.default.createDirectory(
          at: cacheDirectory,
          withIntermediateDirectories: true
        )
        let intervalSec = max(0.01, intervalMs.doubleValue / 1000)
        let session = WaveDepthReaderSession(
          reader: reader,
          output: output,
          preferredTransform: track.preferredTransform,
          intervalSec: intervalSec,
          maximumTimeSec: maximumTimeSec,
          cacheDirectory: cacheDirectory
        )
        self.readerSessions[sessionId] = session

        let naturalRect = CGRect(
          origin: .zero,
          size: track.naturalSize
        ).applying(track.preferredTransform)
        resolve([
          "sessionId": sessionId,
          "durationMs": max(0, assetDurationSec * 1000),
          "width": max(1, Int(abs(naturalRect.width).rounded())),
          "height": max(1, Int(abs(naturalRect.height).rounded())),
          "sourceFrameRate": Double(track.nominalFrameRate),
        ])
      } catch {
        reject("video_reader_start_failed", error.localizedDescription, error)
      }
    }
  }

  private func jpegData(
    from pixelBuffer: CVPixelBuffer,
    transform: CGAffineTransform,
    context: CIContext
  ) throws -> Data {
    var image = CIImage(cvPixelBuffer: pixelBuffer).transformed(by: transform)
    let transformedExtent = image.extent.integral
    image = image.transformed(
      by: CGAffineTransform(
        translationX: -transformedExtent.origin.x,
        y: -transformedExtent.origin.y
      )
    )
    let outputExtent = image.extent.integral
    guard let cgImage = context.createCGImage(image, from: outputExtent),
          let data = UIImage(cgImage: cgImage).jpegData(compressionQuality: 0.92)
    else {
      throw NSError(
        domain: "WaveDepthVideoReader",
        code: 5,
        userInfo: [NSLocalizedDescriptionKey: "Could not encode a video frame"]
      )
    }
    return data
  }

  @objc(readVideoFrameBatch:batchSize:resolver:rejecter:)
  func readVideoFrameBatch(
    _ sessionId: String,
    batchSize: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    readerQueue.async { [weak self] in
      guard let self else { return }
      guard let session = self.readerSessions[sessionId] else {
        reject("video_reader_missing", "The video reader session no longer exists", nil)
        return
      }
      if session.done {
        resolve(["frames": [], "done": true])
        return
      }

      do {
        let targetCount = max(1, min(24, batchSize.intValue))
        var frames: [[String: Any]] = []

        while frames.count < targetCount {
          guard let sample = session.output.copyNextSampleBuffer() else {
            session.done = true
            break
          }
          let presentationTime = CMSampleBufferGetPresentationTimeStamp(sample)
          let timestampSec = CMTimeGetSeconds(presentationTime)
          if !timestampSec.isFinite || timestampSec < 0 {
            continue
          }
          if timestampSec > session.maximumTimeSec + 0.0005 {
            session.done = true
            break
          }
          if timestampSec + 0.0005 < session.nextRequestedTimeSec {
            continue
          }
          guard let pixelBuffer = CMSampleBufferGetImageBuffer(sample) else {
            continue
          }

          let requestedTimeSec = session.nextRequestedTimeSec
          let frameIndex = Int(
            (requestedTimeSec / session.intervalSec).rounded()
          )
          let filename = String(format: "frame-%06d.jpg", session.outputIndex)
          let uri = session.cacheDirectory.appendingPathComponent(filename)
          let data = try jpegData(
            from: pixelBuffer,
            transform: session.preferredTransform,
            context: session.imageContext
          )
          try data.write(to: uri, options: .atomic)
          frames.append([
            "uri": uri.absoluteString,
            "frameIndex": frameIndex,
            "timestampSec": timestampSec,
            "requestedTimeSec": requestedTimeSec,
          ])
          session.outputIndex += 1
          repeat {
            session.nextRequestedTimeSec += session.intervalSec
          } while session.nextRequestedTimeSec <= timestampSec + 0.0005
        }

        if session.reader.status == .failed {
          throw session.reader.error ?? NSError(
            domain: "WaveDepthVideoReader",
            code: 6,
            userInfo: [NSLocalizedDescriptionKey: "Video decoding failed"]
          )
        }
        resolve(["frames": frames, "done": session.done])
      } catch {
        session.done = true
        reject("video_reader_batch_failed", error.localizedDescription, error)
      }
    }
  }

  @objc(closeVideoReader:resolver:rejecter:)
  func closeVideoReader(
    _ sessionId: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    readerQueue.async { [weak self] in
      guard let self else { return }
      if let session = self.readerSessions.removeValue(forKey: sessionId) {
        if session.reader.status == .reading {
          session.reader.cancelReading()
        }
        try? FileManager.default.removeItem(at: session.cacheDirectory)
      }
      resolve(nil)
    }
  }
}
