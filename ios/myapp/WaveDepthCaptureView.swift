import AVFoundation
import CoreMedia
import CoreMotion
import React
import simd
import UIKit

private struct WaveDepthCalibrationSample {
  let presentationTimeSec: Double
  let hostTimeSec: Double
  let width: Int
  let height: Int
  let matrix: simd_float3x3
}

private struct WaveDepthMotionSample {
  let hostTimeSec: Double
  let gravityX: Double
  let gravityY: Double
  let gravityZ: Double
  let quaternionX: Double
  let quaternionY: Double
  let quaternionZ: Double
  let quaternionW: Double
}

@objc(WaveDepthCaptureView)
final class WaveDepthCaptureView: UIView,
  AVCaptureVideoDataOutputSampleBufferDelegate,
  AVCaptureFileOutputRecordingDelegate
{
  @objc var zoomFactor: NSNumber = 1 {
    didSet {
      sessionQueue.async { [weak self] in self?.applyPreviewZoom() }
    }
  }

  @objc var maximumDurationSec: NSNumber = 150

  @objc var recordingRequested = false {
    didSet {
      sessionQueue.async { [weak self] in
        guard let self else { return }
        if self.recordingRequested {
          self.startRecordingIfReady()
        } else {
          self.stopRecordingIfNeeded()
        }
      }
    }
  }

  @objc var onCameraReady: RCTBubblingEventBlock?
  @objc var onRecordingStarted: RCTBubblingEventBlock?
  @objc var onRecordingFinished: RCTBubblingEventBlock?
  @objc var onCaptureError: RCTBubblingEventBlock?

  private let session = AVCaptureSession()
  private let sessionQueue = DispatchQueue(
    label: "com.jeyusong2.wavedepth.capture-session",
    qos: .userInitiated
  )
  private let sampleQueue = DispatchQueue(
    label: "com.jeyusong2.wavedepth.capture-samples",
    qos: .userInteractive
  )
  private let motionQueue: OperationQueue = {
    let queue = OperationQueue()
    queue.name = "com.jeyusong2.wavedepth.capture-motion"
    queue.maxConcurrentOperationCount = 1
    queue.qualityOfService = .userInteractive
    return queue
  }()
  private let motionManager = CMMotionManager()
  private let metadataLock = NSLock()
  private let movieOutput = AVCaptureMovieFileOutput()
  private let videoDataOutput = AVCaptureVideoDataOutput()
  private lazy var previewLayer = AVCaptureVideoPreviewLayer(session: session)

  private var captureDevice: AVCaptureDevice?
  private var configured = false
  private var intrinsicDeliveryEnabled = false
  private var distortionCorrectionEnabled = false
  private var outputURL: URL?
  private var collectingMetadata = false
  private var firstVideoPresentationTimeSec: Double?
  private var firstVideoHostTimeSec: Double?
  private var calibrationSamples: [WaveDepthCalibrationSample] = []
  private var motionSamples: [WaveDepthMotionSample] = []

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .black
    previewLayer.videoGravity = .resizeAspectFill
    layer.insertSublayer(previewLayer, at: 0)
    sessionQueue.async { [weak self] in self?.configureSession() }
  }

  required init?(coder: NSCoder) {
    super.init(coder: coder)
    backgroundColor = .black
    previewLayer.videoGravity = .resizeAspectFill
    layer.insertSublayer(previewLayer, at: 0)
    sessionQueue.async { [weak self] in self?.configureSession() }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    previewLayer.frame = bounds
  }

  deinit {
    motionManager.stopDeviceMotionUpdates()
    if movieOutput.isRecording {
      movieOutput.stopRecording()
    }
    if session.isRunning {
      session.stopRunning()
    }
  }

  private func configureSession() {
#if targetEnvironment(simulator)
    emitError("The measurement camera requires a physical iPhone.")
    return
#else
    guard !configured else { return }
    guard let device = AVCaptureDevice.default(
      .builtInWideAngleCamera,
      for: .video,
      position: .back
    ) else {
      emitError("The iPhone wide camera is unavailable.")
      return
    }

    do {
      let input = try AVCaptureDeviceInput(device: device)
      session.beginConfiguration()
      session.sessionPreset = .hd1920x1080
      guard session.canAddInput(input) else {
        session.commitConfiguration()
        emitError("The wide camera could not be attached.")
        return
      }
      session.addInput(input)

      // A nearby intrinsic sample can serve a frame if this lightweight
      // callback ever falls behind; never back-pressure the recorded movie.
      videoDataOutput.alwaysDiscardsLateVideoFrames = true
      videoDataOutput.videoSettings = [
        kCVPixelBufferPixelFormatTypeKey as String:
          kCVPixelFormatType_32BGRA,
      ]
      videoDataOutput.setSampleBufferDelegate(self, queue: sampleQueue)
      guard session.canAddOutput(videoDataOutput) else {
        session.commitConfiguration()
        emitError("Calibrated video frames are unavailable.")
        return
      }
      session.addOutput(videoDataOutput)

      guard session.canAddOutput(movieOutput) else {
        session.commitConfiguration()
        emitError("Video recording output is unavailable.")
        return
      }
      session.addOutput(movieOutput)
      session.commitConfiguration()

      try device.lockForConfiguration()
      do {
        defer { device.unlockForConfiguration() }
        if device.isFocusModeSupported(.continuousAutoFocus) {
          device.focusMode = .continuousAutoFocus
        }
        if device.isExposureModeSupported(.continuousAutoExposure) {
          device.exposureMode = .continuousAutoExposure
        }
        if device.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) {
          device.whiteBalanceMode = .continuousAutoWhiteBalance
        }
        if device.isGeometricDistortionCorrectionSupported {
          device.isGeometricDistortionCorrectionEnabled = true
          distortionCorrectionEnabled =
            device.isGeometricDistortionCorrectionEnabled
        }
        let requestedFps = 30.0
        let supportsFps = device.activeFormat.videoSupportedFrameRateRanges
          .contains { range in
            requestedFps >= range.minFrameRate &&
              requestedFps <= range.maxFrameRate
          }
        if supportsFps {
          let duration = CMTime(value: 1, timescale: 30)
          device.activeVideoMinFrameDuration = duration
          device.activeVideoMaxFrameDuration = duration
        }
        device.isSubjectAreaChangeMonitoringEnabled = true
      }

      configureVideoConnection(videoDataOutput.connection(with: .video))
      configureVideoConnection(movieOutput.connection(with: .video))
      if let connection = videoDataOutput.connection(with: .video),
         connection.isCameraIntrinsicMatrixDeliverySupported
      {
        connection.isCameraIntrinsicMatrixDeliveryEnabled = true
        intrinsicDeliveryEnabled =
          connection.isCameraIntrinsicMatrixDeliveryEnabled
      }
      if let connection = movieOutput.connection(with: .video),
         movieOutput.availableVideoCodecTypes.contains(.h264)
      {
        movieOutput.setOutputSettings(
          [AVVideoCodecKey: AVVideoCodecType.h264],
          for: connection
        )
      }

      captureDevice = device
      configured = true
      applyPreviewZoom()
      session.startRunning()
      emit(onCameraReady, body: [
        "maximumZoomFactor": min(
          2.0,
          Double(device.activeFormat.videoMaxZoomFactor)
        ),
        "intrinsicDeliveryAvailable": intrinsicDeliveryEnabled,
      ])
      if recordingRequested {
        startRecordingIfReady()
      }
    } catch {
      emitError(error.localizedDescription)
    }
#endif
  }

  private func configureVideoConnection(_ connection: AVCaptureConnection?) {
    guard let connection else { return }
    if connection.isVideoOrientationSupported {
      connection.videoOrientation = .portrait
    }
    if connection.isVideoStabilizationSupported {
      connection.preferredVideoStabilizationMode = .off
    }
  }

  private func applyPreviewZoom() {
    guard configured, !movieOutput.isRecording, let device = captureDevice else {
      return
    }
    do {
      try device.lockForConfiguration()
      defer { device.unlockForConfiguration() }
      let requested = max(1, zoomFactor.doubleValue)
      device.videoZoomFactor = min(
        CGFloat(requested),
        min(2, device.activeFormat.videoMaxZoomFactor)
      )
    } catch {
      emitError(error.localizedDescription)
    }
  }

  private func lockMeasurementCamera() throws {
    guard let device = captureDevice else { return }
    try device.lockForConfiguration()
    defer { device.unlockForConfiguration() }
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
    let requested = max(1, zoomFactor.doubleValue)
    device.videoZoomFactor = min(
      CGFloat(requested),
      min(2, device.activeFormat.videoMaxZoomFactor)
    )
  }

  private func unlockPreviewCamera() {
    guard let device = captureDevice else { return }
    do {
      try device.lockForConfiguration()
      defer { device.unlockForConfiguration() }
      if device.isFocusModeSupported(.continuousAutoFocus) {
        device.focusMode = .continuousAutoFocus
      }
      if device.isExposureModeSupported(.continuousAutoExposure) {
        device.exposureMode = .continuousAutoExposure
      }
      if device.isWhiteBalanceModeSupported(.continuousAutoWhiteBalance) {
        device.whiteBalanceMode = .continuousAutoWhiteBalance
      }
      device.isSubjectAreaChangeMonitoringEnabled = true
    } catch {
      // Preview recovery is best-effort after the completed movie is safe.
    }
  }

  private func startRecordingIfReady() {
    guard configured, session.isRunning, !movieOutput.isRecording else { return }
    do {
      try lockMeasurementCamera()
      resetMetadata()
      let url = FileManager.default.temporaryDirectory
        .appendingPathComponent("WaveDepth-\(UUID().uuidString).mov")
      outputURL = url
      movieOutput.maxRecordedDuration = CMTime(
        seconds: max(1, maximumDurationSec.doubleValue),
        preferredTimescale: 600
      )
      movieOutput.startRecording(to: url, recordingDelegate: self)
    } catch {
      emitError(error.localizedDescription)
    }
  }

  private func stopRecordingIfNeeded() {
    if movieOutput.isRecording {
      movieOutput.stopRecording()
    }
  }

  private func resetMetadata() {
    metadataLock.lock()
    collectingMetadata = false
    firstVideoPresentationTimeSec = nil
    firstVideoHostTimeSec = nil
    calibrationSamples.removeAll(keepingCapacity: true)
    motionSamples.removeAll(keepingCapacity: true)
    metadataLock.unlock()
  }

  func fileOutput(
    _ output: AVCaptureFileOutput,
    didStartRecordingTo fileURL: URL,
    from connections: [AVCaptureConnection]
  ) {
    metadataLock.lock()
    collectingMetadata = true
    metadataLock.unlock()
    startMotionCapture()
    emit(onRecordingStarted, body: [:])
    if !recordingRequested {
      sessionQueue.async { [weak self] in self?.stopRecordingIfNeeded() }
    }
  }

  func fileOutput(
    _ output: AVCaptureFileOutput,
    didFinishRecordingTo outputFileURL: URL,
    from connections: [AVCaptureConnection],
    error: Error?
  ) {
    motionManager.stopDeviceMotionUpdates()
    metadataLock.lock()
    collectingMetadata = false
    let firstVideoPresentation = firstVideoPresentationTimeSec
    let firstVideoHost = firstVideoHostTimeSec
    let calibration = calibrationSamples
    let motion = motionSamples
    metadataLock.unlock()

    let nsError = error as NSError?
    let completedSuccessfully =
      error == nil ||
      (nsError?.userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool == true)
    guard completedSuccessfully else {
      try? FileManager.default.removeItem(at: outputFileURL)
      emitError(error?.localizedDescription ?? "Video recording failed.")
      sessionQueue.async { [weak self] in self?.unlockPreviewCamera() }
      return
    }

    let durationSec = max(0, CMTimeGetSeconds(movieOutput.recordedDuration))
    do {
      let sidecarURL = try writeSidecar(
        videoURL: outputFileURL,
        durationSec: durationSec,
        firstVideoPresentationTimeSec: firstVideoPresentation,
        firstVideoHostTimeSec: firstVideoHost,
        calibration: calibration,
        motion: motion
      )
      let metadata = captureMetadata(calibration: calibration)
      emit(onRecordingFinished, body: [
        "uri": outputFileURL.absoluteString,
        "durationMs": durationSec * 1000,
        "motionUri": sidecarURL.absoluteString,
        "captureMetadata": metadata,
      ])
    } catch {
      try? FileManager.default.removeItem(at: outputFileURL)
      emitError(error.localizedDescription)
    }
    outputURL = nil
    sessionQueue.async { [weak self] in self?.unlockPreviewCamera() }
  }

  func captureOutput(
    _ output: AVCaptureOutput,
    didOutput sampleBuffer: CMSampleBuffer,
    from connection: AVCaptureConnection
  ) {
    metadataLock.lock()
    let shouldCollect = collectingMetadata
    metadataLock.unlock()
    guard shouldCollect else { return }

    let presentation = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    let presentationSec = CMTimeGetSeconds(presentation)
    guard presentationSec.isFinite else { return }
    let hostTimeSec = hostTimeSeconds(for: presentation)
    metadataLock.lock()
    if collectingMetadata {
      if firstVideoPresentationTimeSec == nil {
        firstVideoPresentationTimeSec = presentationSec
      }
      if firstVideoHostTimeSec == nil {
        firstVideoHostTimeSec = hostTimeSec
      }
    }
    metadataLock.unlock()

    guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer),
          let matrix = intrinsicMatrix(from: sampleBuffer)
    else {
      return
    }
    let sample = WaveDepthCalibrationSample(
      presentationTimeSec: presentationSec,
      hostTimeSec: hostTimeSec,
      width: max(1, CVPixelBufferGetWidth(pixelBuffer)),
      height: max(1, CVPixelBufferGetHeight(pixelBuffer)),
      matrix: matrix
    )
    metadataLock.lock()
    if collectingMetadata {
      calibrationSamples.append(sample)
    }
    metadataLock.unlock()
  }

  private func intrinsicMatrix(
    from sampleBuffer: CMSampleBuffer
  ) -> simd_float3x3? {
    guard let attachment = CMGetAttachment(
      sampleBuffer,
      key: kCMSampleBufferAttachmentKey_CameraIntrinsicMatrix,
      attachmentModeOut: nil
    ), let data = attachment as? Data,
      data.count >= MemoryLayout<simd_float3x3>.size
    else {
      return nil
    }
    var matrix = matrix_identity_float3x3
    _ = withUnsafeMutableBytes(of: &matrix) { destination in
      data.copyBytes(to: destination)
    }
    return matrix
  }

  private func hostTimeSeconds(for presentationTime: CMTime) -> Double {
    if let masterClock = session.masterClock {
      let converted = CMSyncConvertTime(
        presentationTime,
        from: masterClock,
        to: CMClockGetHostTimeClock()
      )
      let seconds = CMTimeGetSeconds(converted)
      if seconds.isFinite { return seconds }
    }
    return ProcessInfo.processInfo.systemUptime
  }

  private func startMotionCapture() {
    guard motionManager.isDeviceMotionAvailable else { return }
    motionManager.deviceMotionUpdateInterval = 0.02
    motionManager.startDeviceMotionUpdates(
      using: .xArbitraryZVertical,
      to: motionQueue
    ) { [weak self] motion, _ in
      guard let self, let motion else { return }
      let gravity = motion.gravity
      let quaternion = motion.attitude.quaternion
      let sample = WaveDepthMotionSample(
        hostTimeSec: motion.timestamp,
        gravityX: gravity.x,
        gravityY: gravity.y,
        gravityZ: gravity.z,
        quaternionX: quaternion.x,
        quaternionY: quaternion.y,
        quaternionZ: quaternion.z,
        quaternionW: quaternion.w
      )
      self.metadataLock.lock()
      if self.collectingMetadata {
        self.motionSamples.append(sample)
      }
      self.metadataLock.unlock()
    }
  }

  private func writeSidecar(
    videoURL: URL,
    durationSec: Double,
    firstVideoPresentationTimeSec: Double?,
    firstVideoHostTimeSec: Double?,
    calibration: [WaveDepthCalibrationSample],
    motion: [WaveDepthMotionSample]
  ) throws -> URL {
    let firstPresentation = firstVideoPresentationTimeSec ??
      calibration.first?.presentationTimeSec ?? 0
    let firstHost = firstVideoHostTimeSec ??
      calibration.first?.hostTimeSec ?? motion.first?.hostTimeSec ?? 0
    let calibrationJSON: [[String: Any]] = calibration.map { sample in
      let matrix = sample.matrix
      return [
        "timeSec": sample.presentationTimeSec - firstPresentation,
        "hostTimeSec": sample.hostTimeSec - firstHost,
        "width": sample.width,
        "height": sample.height,
        "fx": Double(matrix.columns.0.x),
        "fy": Double(matrix.columns.1.y),
        "cx": Double(matrix.columns.2.x),
        "cy": Double(matrix.columns.2.y),
      ]
    }
    let motionJSON: [[String: Any]] = motion.compactMap { sample in
      let timeSec = sample.hostTimeSec - firstHost
      guard timeSec >= -0.5 && timeSec <= durationSec + 0.5 else { return nil }
      return [
        "timeSec": timeSec,
        "gravityX": sample.gravityX,
        "gravityY": sample.gravityY,
        "gravityZ": sample.gravityZ,
        "quaternionX": sample.quaternionX,
        "quaternionY": sample.quaternionY,
        "quaternionZ": sample.quaternionZ,
        "quaternionW": sample.quaternionW,
      ]
    }
    let payload: [String: Any] = [
      "version": 2,
      "timingSource": firstVideoHostTimeSec != nil
        ? "capture-host-clock"
        : "motion-relative",
      "intrinsicSource": intrinsicDeliveryEnabled
        ? "sample-buffer-matrix"
        : "unavailable",
      "distortionCorrected": distortionCorrectionEnabled,
      "videoDurationSec": durationSec,
      "calibration": calibrationJSON,
      "motion": motionJSON,
    ]
    let data = try JSONSerialization.data(withJSONObject: payload)
    let sidecarURL = videoURL.deletingPathExtension()
      .appendingPathExtension("capture.json")
    try data.write(to: sidecarURL, options: .atomic)
    return sidecarURL
  }

  private func captureMetadata(
    calibration: [WaveDepthCalibrationSample]
  ) -> [String: Any] {
    guard let device = captureDevice else { return [:] }
    let formatDescription = device.activeFormat.formatDescription
    let formatDimensions = CMVideoFormatDescriptionGetDimensions(formatDescription)
    let fieldOfViewDeg = Double(device.activeFormat.videoFieldOfView)
    let fieldOfViewRad = fieldOfViewDeg * .pi / 180
    let baseFocalPx = fieldOfViewRad > 0
      ? 0.5 * Double(max(1, formatDimensions.width)) /
        tan(0.5 * fieldOfViewRad)
      : 0
    let first = calibration.first
    let frameDuration = CMTimeGetSeconds(device.activeVideoMinFrameDuration)
    return [
      "lensType": device.deviceType.rawValue,
      "lensName": device.localizedName,
      "lensUniqueId": device.uniqueID,
      "formatWidth": max(1, Int(formatDimensions.width)),
      "formatHeight": max(1, Int(formatDimensions.height)),
      "fieldOfViewDeg": fieldOfViewDeg,
      "baseFocalPx": baseFocalPx,
      "effectiveFocalPx": first.map { Double($0.matrix.columns.0.x) }
        ?? baseFocalPx * Double(device.videoZoomFactor),
      "principalPointX": first.map { Double($0.matrix.columns.2.x) }
        ?? Double(max(1, formatDimensions.width)) / 2,
      "principalPointY": first.map { Double($0.matrix.columns.2.y) }
        ?? Double(max(1, formatDimensions.height)) / 2,
      "intrinsicReferenceWidth": first?.width ?? 0,
      "intrinsicReferenceHeight": first?.height ?? 0,
      "intrinsicAvailable": first != nil,
      "intrinsicSampleCount": calibration.count,
      "distortionCorrected": distortionCorrectionEnabled,
      "zoomFactor": Double(device.videoZoomFactor),
      "iso": Double(device.iso),
      "exposureDurationSec": CMTimeGetSeconds(device.exposureDuration),
      "lensPosition": Double(device.lensPosition),
      "frameRate": frameDuration > 0 ? 1 / frameDuration : 0,
      "focusLocked": device.focusMode == .locked,
      "exposureLocked":
        device.exposureMode == .locked || device.exposureMode == .custom,
      "whiteBalanceLocked": device.whiteBalanceMode == .locked,
    ]
  }

  private func emit(
    _ event: RCTBubblingEventBlock?,
    body: [String: Any]
  ) {
    DispatchQueue.main.async { event?(body) }
  }

  private func emitError(_ message: String) {
    emit(onCaptureError, body: ["message": message])
  }
}

@objc(WaveDepthCaptureViewManager)
final class WaveDepthCaptureViewManager: RCTViewManager {
  override static func requiresMainQueueSetup() -> Bool {
    true
  }

  override func view() -> UIView! {
    WaveDepthCaptureView(frame: .zero)
  }
}
