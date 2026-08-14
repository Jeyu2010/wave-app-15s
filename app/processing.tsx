import { useState, useEffect, useRef } from "react";
import {
  View,
  Text,
  StyleSheet,
  Pressable,
} from "react-native";
import * as VideoThumbnails from "expo-video-thumbnails";
import * as FileSystem from "expo-file-system/legacy";
import { WebView } from "react-native-webview";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import { fmtNum } from "../src/i18n/format";
import { ColorProfile } from "../lib/ballDetector";
import {
  VISION_ENGINE_HTML,
  cancelVisionEngineWaiters,
  handleVisionMessage,
  detectBalls,
  rejectPendingVisionRequests,
  resetTracking,
  seedTracking,
  waitForReady,
} from "../lib/visionEngine";
import {
  isOperationTimeoutError,
  withTimeout,
} from "../lib/asyncTimeout";
import {
  isVisionRequestTimeoutError,
  shouldReapplyUserSeedAfterRecovery,
} from "../lib/visionRequestBroker";
import {
  bandPassSamples,
  estimateDiagnosticPeriodCandidates,
  estimateDominantPeriods,
  fitSineAtFrequency,
  fitMultiSineAtFrequencies,
  medianSmoothSamplesByTime,
  assessTemporalCoverage,
} from "../lib/signalAnalysis";
import {
  CameraCaptureMetadata,
} from "../lib/cameraZoom";
import { DEFAULT_FOCAL_LENGTH_PX, getFocalLengthPx } from "../lib/distanceCalc";
import { reconstructBallWorldPosition } from "../lib/ballGeometry";
import {
  cameraIntrinsicsAt,
  parseCaptureSidecar,
  synchronizedOrientationAt,
} from "../lib/captureCalibration";
import { filterCleanStationaryFrames } from "../lib/trackingQuality";
import {
  ballSpectrumAndStripPeriodAgree,
  BALL_STRIP_AGREEMENT_TOLERANCE,
  combinePeriodConfidence,
  MIN_COMPLETE_WAVE_CYCLES,
  periodDifferenceRatio,
  selectJointCalculationPeriod,
  selectBestWaterStripFit,
  selectRelaxedWaterStripFit,
  waterFitsSupportingSelection,
  WaterStripPeriodFit,
} from "../lib/waterStripAnalysis";
import { Z_S } from "../constants/physics";
import {
  ANALYSIS_FRAME_INTERVAL_MS,
  ANALYSIS_FRAME_RATE,
  DIAMETER_MEDIAN_WINDOW_SEC,
  MAX_ANALYSIS_FRAMES,
  MAX_ANALYZED_DURATION_SEC,
  MEASUREMENT_SEGMENT_SEC,
  MIN_SEGMENT_TRACKING_COVERAGE,
  POSITION_MEDIAN_WINDOW_SEC,
  WATER_STRIP_MIN_DURATION_SEC,
  completeSegmentCount,
  measurementTimeBounds,
  samplesForDuration,
} from "../constants/measurement";
import {
  closeTimestampedVideoReader,
  hasNativeTimestampedVideoReader,
  readTimestampedVideoFrameBatch,
  startTimestampedVideoReader,
} from "../lib/videoFrameReader";
import {
  attachReferenceComponentAmplitudes,
  saveMeasurementResult,
  type MeasurementQualityIssue,
} from "../lib/measurementResultStore";
import { applyZoomToFocalLength } from "../lib/zoomCalibration";
import {
  deleteLocalFileQuietly,
  deleteLocalFilesQuietly,
} from "../lib/fileCleanup";

type MotionSample = {
  t: number;
  ax: number;
  ay: number;
  az: number;
  beta?: number;
  gamma?: number;
  orientation?: number;
};

type Orientation = { roll: number; pitchDown: number };
const ZERO_ORIENTATION: Orientation = { roll: 0, pitchDown: 0 };

const FRAME_INTERVAL_MS = ANALYSIS_FRAME_INTERVAL_MS;
const MAX_FRAMES = MAX_ANALYSIS_FRAMES;
const FPS = ANALYSIS_FRAME_RATE;
const SEGMENT_SEC = MEASUREMENT_SEGMENT_SEC;
const WAVE_MIN_PERIOD_SEC = 3;
const WAVE_MAX_PERIOD_SEC = 10;
const RELAXED_WAVE_MIN_PERIOD_SEC = 1.5;
const RELAXED_WAVE_MAX_PERIOD_SEC = 15;
const RELAXED_MIN_COMPLETE_WAVE_CYCLES = 0.75;
const WAVE_PERIOD_STEP_SEC = 0.1;
const MIN_REASONABLE_BALL_DIAMETER_PX = 3;
const RELAXED_MIN_BALL_DIAMETER_PX = 2;
const MAX_REASONABLE_BALL_DIAMETER_FRAME_RATIO = 0.35;
const STRICT_MIN_TRACKING_CONFIDENCE = 0.2;
const RELAXED_MIN_TRACKING_CONFIDENCE = 0.05;
const RELAXED_MIN_TRACKING_COVERAGE = 0.08;
const MIN_FIT_SAMPLES = 6;
const RELAXED_SEGMENT_CYCLE_FRACTION = 0.5;
const WAVE_FAST_FILTER_SIGMA_SEC = 0.45;
const WAVE_FAST_FILTER_RADIUS_SEC = 1.35;
const WAVE_SLOW_DRIFT_SIGMA_SEC = 2;
const WAVE_SLOW_DRIFT_RADIUS_SEC = 6;
const WATER_STRIP_MIN_SAMPLES = samplesForDuration(
  WATER_STRIP_MIN_DURATION_SEC,
  FPS
);
const THUMBNAIL_EXTRACTION_TIMEOUT_MS = 15000;
const VISION_RELOAD_TIMEOUT_MS = 10000;
const MAX_VISION_RECOVERY_ATTEMPTS = 2;
const MAX_CONSECUTIVE_FRAME_ERRORS = 3;
const MAX_PENDING_FRAME_DELETIONS = 6;

type BallInfo = {
  id: number;
  colorProfile: ColorProfile;
  colorName: string;
  colorHex: string;
  diameter: number;
};

type TrackingData = {
  frames: {
    frameIndex: number;
    timeSec: number;
    x: number;
    y: number;
    pixelDiameter: number;
    confidence: number;
    localizationUncertaintyPx?: number;
    radiusUncertaintyPx?: number;
    circularity?: number;
    circleResidualPx?: number;
  }[];
};

type WaterStripSample = {
  frameIndex: number;
  timeSec: number;
  regionId: string;
  angleDeg: number;
  brightness: number;
  rawBrightness?: number;
  globalBrightness?: number;
  edgeEnergy?: number;
  contrast: number;
  usableFraction: number;
  registrationX?: number;
  registrationY?: number;
  registrationConfidence?: number;
  tetherMaskedFraction?: number;
  staticMaskedFraction?: number;
};

type BallSeed = {
  id: number;
  x: number;
  y: number;
  frameWidth: number;
  frameHeight: number;
  timeMs?: number;
  pixelDiameter?: number;
  thumbnailUri?: string;
};

type ProcessingActivityStage =
  | "waiting-frame"
  | "analyzing-frame"
  | "recovering-engine"
  | "finalizing";

type ProcessingActivity = {
  stage: ProcessingActivityStage;
  currentFrame: number;
  totalFrames?: number;
  startedAtMs: number;
};

export default function ProcessingScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const { t } = useTranslation();
  const webviewRef = useRef<WebView>(null);
  const pipelineStartedRef = useRef(false);
  const cancelledRef = useRef(false);
  const resultsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ownedTempUrisRef = useRef(new Set<string>());
  const visionReadyRef = useRef(false);
  const visionFailureReasonRef = useRef<string | undefined>(undefined);
  const visionTerminationCountRef = useRef(0);
  const initialVisionReloadCountRef = useRef(0);
  const activityRef = useRef<ProcessingActivity | null>(null);

  const videoUri = params.videoUri as string;
  const motionUriParam =
    typeof params.motionUri === "string" ? params.motionUri : undefined;
  const ball: BallInfo | null = (() => {
    try {
      const arr: BallInfo[] = JSON.parse(params.registeredBalls as string);
      return arr.length > 0 ? arr[0] : null;
    } catch {
      return null;
    }
  })();
  const ballSeed: BallSeed | null = (() => {
    try {
      return typeof params.ballSeed === "string"
        ? JSON.parse(params.ballSeed)
        : null;
    } catch {
      return null;
    }
  })();
  const seedThumbnailUri = ballSeed?.thumbnailUri;

  const [status, setStatus] = useState(t("processing.preparing"));
  const [progress, setProgress] = useState(0);
  const [phase, setPhase] = useState<string>("init");

  const [extractedFrameCount, setExtractedFrameCount] = useState(0);
  const [tracking, setTracking] = useState<TrackingData | null>(null);
  const [resultSummary, setResultSummary] = useState("");
  const [activitySnapshot, setActivitySnapshot] = useState<
    (ProcessingActivity & { elapsedSec: number }) | null
  >(null);

  function setProcessingActivity(
    stage: ProcessingActivityStage,
    currentFrame: number,
    totalFrames?: number
  ) {
    const previous = activityRef.current;
    activityRef.current = {
      stage,
      currentFrame,
      totalFrames,
      startedAtMs:
        previous?.stage === stage &&
        previous.currentFrame === currentFrame &&
        previous.totalFrames === totalFrames
          ? previous.startedAtMs
          : Date.now(),
    };
  }

  function clearProcessingActivity() {
    activityRef.current = null;
    setActivitySnapshot(null);
  }

  useEffect(() => {
    const timer = setInterval(() => {
      const activity = activityRef.current;
      if (!activity || cancelledRef.current) return;
      setActivitySnapshot({
        ...activity,
        elapsedSec: Math.max(
          0,
          Math.floor((Date.now() - activity.startedAtMs) / 1000)
        ),
      });
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    cancelledRef.current = false;
    const ownedTempUris = ownedTempUrisRef.current;
    return () => {
      cancelledRef.current = true;
      visionReadyRef.current = false;
      activityRef.current = null;
      cancelVisionEngineWaiters(new Error("Processing screen closed"));
      if (resultsTimerRef.current !== null) {
        clearTimeout(resultsTimerRef.current);
        resultsTimerRef.current = null;
      }
      const uris = [
        ...ownedTempUris,
        videoUri,
        motionUriParam,
        seedThumbnailUri,
      ];
      ownedTempUris.clear();
      void deleteLocalFilesQuietly(uris);
    };
  }, [motionUriParam, seedThumbnailUri, videoUri]);

  function onWebViewMsg(event: any) {
    handleVisionMessage(event);

    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg.type === "ready") {
        visionReadyRef.current = true;
        visionFailureReasonRef.current = undefined;
      }
      if (
        msg.type === "ready" &&
        !pipelineStartedRef.current &&
        !cancelledRef.current
      ) {
        pipelineStartedRef.current = true;
        void runPipeline();
      }
    } catch {}
  }

  function markVisionUnavailable(reason: string, terminated: boolean) {
    if (cancelledRef.current) return;
    visionReadyRef.current = false;
    visionFailureReasonRef.current = reason;
    if (terminated) visionTerminationCountRef.current++;
    cancelVisionEngineWaiters(new Error(reason));

    if (!pipelineStartedRef.current) {
      if (initialVisionReloadCountRef.current < 1 && webviewRef.current) {
        initialVisionReloadCountRef.current++;
        setStatus(t("processing.recovering_vision_engine"));
        webviewRef.current.reload();
      } else {
        setPhase("error");
        setStatus(t("processing.error_prefix", { reason }));
      }
    }
  }

  async function runPipeline() {
    let nativeReaderSessionId: string | undefined;
    try {
      if (cancelledRef.current) return;
      if (!ball) {
        setPhase("error");
        setStatus(t("processing.no_registered_ball"));
        return;
      }
      const qualityIssues: MeasurementQualityIssue[] = [];
      const addQualityIssue = (issue: MeasurementQualityIssue) => {
        if (!qualityIssues.includes(issue)) qualityIssues.push(issue);
      };
      const processingStartedAtMs = Date.now();
      const ballColor = t("ballRegister.color_" + ball.colorName);
      // Native captures store per-frame intrinsics and Core Motion gravity on
      // the same host clock as the movie. Older array-only motion files remain
      // supported so saved/manual payloads continue to process normally.
      const motionUri = motionUriParam;
      let motionRaw: MotionSample[] = [];
      let captureSidecar = parseCaptureSidecar(undefined);
      if (motionUri) {
        try {
          const json = await FileSystem.readAsStringAsync(motionUri);
          const parsed: unknown = JSON.parse(json);
          if (Array.isArray(parsed)) {
            motionRaw = parsed as MotionSample[];
          } else {
            captureSidecar = parseCaptureSidecar(parsed);
          }
        } catch {
          motionRaw = [];
        }
      }

      function imageGravityAxes(
        gx: number,
        gy: number,
        orientation?: number
      ): { x: number; y: number } {
        switch (orientation) {
          case 90:
            return { x: gy, y: -gx };
          case -90:
            return { x: -gy, y: gx };
          case 180:
            return { x: -gx, y: -gy };
          default:
            return { x: gx, y: gy };
        }
      }

      // 1-pole EMA on accelerationIncludingGravity to recover a smooth
      // gravity vector. We map it into the recorded screen orientation before
      // deriving roll/pitch, so landscape recordings do not reuse portrait
      // axes by accident.
      const motionAngles: {
        timeSec: number;
        roll: number;
        pitchDown: number;
      }[] = [];
      if (motionRaw.length > 0) {
        let gx = motionRaw[0].ax;
        let gy = motionRaw[0].ay;
        let gz = motionRaw[0].az;
        for (let k = 0; k < motionRaw.length; k++) {
          const s = motionRaw[k];
          // dt in ms; α = dt / (τ + dt) with τ = 500 ms.
          const dt = k === 0 ? 20 : Math.max(1, s.t - motionRaw[k - 1].t);
          const alpha = dt / (500 + dt);
          gx += alpha * (s.ax - gx);
          gy += alpha * (s.ay - gy);
          gz += alpha * (s.az - gz);

          const imageG = imageGravityAxes(gx, gy, s.orientation);
          const cameraGravityX = imageG.x;
          const cameraGravityY = -imageG.y;
          const cameraGravityZ = -gz;
          const roll = Math.atan2(-cameraGravityX, cameraGravityY);
          const pitchDown = Math.atan2(
            cameraGravityZ,
            Math.hypot(cameraGravityX, cameraGravityY)
          );
          motionAngles.push({ timeSec: s.t / 1000, roll, pitchDown });
        }
      }

      function orientationAt(timeSec: number): Orientation {
        if (captureSidecar.motion.length > 0) {
          return synchronizedOrientationAt(captureSidecar.motion, timeSec);
        }
        if (motionAngles.length === 0) return ZERO_ORIENTATION;
        // Binary search for the two legacy samples bracketing the frame.
        let lo = 0;
        let hi = motionAngles.length - 1;
        if (timeSec <= motionAngles[lo].timeSec) return motionAngles[lo];
        if (timeSec >= motionAngles[hi].timeSec) return motionAngles[hi];
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (motionAngles[mid].timeSec <= timeSec) lo = mid;
          else hi = mid;
        }
        const a = motionAngles[lo];
        const b = motionAngles[hi];
        const f =
          (timeSec - a.timeSec) /
          Math.max(0.001, b.timeSec - a.timeSec);
        return {
          roll: a.roll + f * (b.roll - a.roll),
          pitchDown: a.pitchDown + f * (b.pitchDown - a.pitchDown),
        };
      }

      function avgOrientationOverTimes(timesSec: number[]): Orientation {
        if (
          (captureSidecar.motion.length === 0 && motionAngles.length === 0) ||
          timesSec.length === 0
        ) {
          return ZERO_ORIENTATION;
        }
        let sumRoll = 0;
        let sumPitch = 0;
        for (const timeSec of timesSec) {
          const o = orientationAt(timeSec);
          sumRoll += o.roll;
          sumPitch += o.pitchDown;
        }
        return {
          roll: sumRoll / timesSec.length,
          pitchDown: sumPitch / timesSec.length,
        };
      }

      // PHASES 1+2: Extract & track in parallel.
      // Producer runs `getThumbnailAsync` with concurrency 3 and pushes
      // URIs into `extracted` in order. Consumer pulls each URI as soon
      // as it lands and ships it through the WebView. Wall-clock collapses
      // from T_extract + T_track to ~max(T_extract, T_track).
      setPhase("tracking");
      setStatus(t("processing.extracting_and_tracking"));

      // Cap extraction to the actual recorded length when known —
      // expo-video-thumbnails clamps past video end instead of failing,
      // so without this we'd spend minutes extracting phantom duplicates.
      const videoDurationMsRaw = params.videoDurationMs as string | undefined;
      const routeVideoDurationMs = videoDurationMsRaw
        ? parseFloat(videoDurationMsRaw)
        : NaN;
      const sidecarVideoDurationMs = captureSidecar.videoDurationSec
        ? captureSidecar.videoDurationSec * 1000
        : NaN;
      let analyzedVideoDurationMs =
        isFinite(routeVideoDurationMs) && routeVideoDurationMs > 0
          ? routeVideoDurationMs
          : sidecarVideoDurationMs;
      const cameraMetadata: CameraCaptureMetadata | undefined = (() => {
        try {
          return typeof params.cameraMetadata === "string"
            ? JSON.parse(params.cameraMetadata)
            : undefined;
        } catch {
          return undefined;
        }
      })();
      const recordingZoomFactorRaw =
        typeof params.cameraZoomFactor === "string"
          ? Number(params.cameraZoomFactor)
          : NaN;
      const recordingZoomFactor =
        Number.isFinite(recordingZoomFactorRaw) && recordingZoomFactorRaw >= 1
          ? Math.min(2, recordingZoomFactorRaw)
          : 1;
      const hasKnownVideoDuration =
        isFinite(analyzedVideoDurationMs) && analyzedVideoDurationMs > 0;
      const effectiveMaxFrames =
        hasKnownVideoDuration
          ? Math.min(
              MAX_FRAMES,
              Math.ceil(analyzedVideoDurationMs / FRAME_INTERVAL_MS)
            )
          : MAX_FRAMES;
      // Do not present MAX_FRAMES as the video's real length when capture
      // metadata is absent. It remains only the safety cap for progress math;
      // the heartbeat gains an exact total from the native reader or once
      // extraction finishes.
      let expectedFrameCount: number | undefined = hasKnownVideoDuration
        ? effectiveMaxFrames
        : undefined;

      let imageWidth = 0;
      let imageHeight = 0;
      // `frameIndex` is the original time-grid position
      // (idx * FRAME_INTERVAL_MS), preserved across extraction failures so
      // motion-correction lookups and segment boundaries don't skew when
      // individual thumbnails fail.
      const extracted: {
        uri: string;
        frameIndex: number;
        timeSec: number;
      }[] = [];
      let sourceFrameRate = FPS;
      let frameTimestampSource: "native" | "synthetic" = "synthetic";
      let focalThumbnailUri: string | undefined;
      let extractionDone = false;
      let stopExtraction = false;
      let extractionFailure: string | undefined;
      let extractionTimeoutCount = 0;
      let extractionBatchCount = 0;
      let extractionBatchTotalMs = 0;
      let extractionBatchMaxMs = 0;

      // Single-shot waiters notified after every batch (or at end).
      let frameWaiters: (() => void)[] = [];
      const notifyFrames = () => {
        const ws = frameWaiters;
        frameWaiters = [];
        for (const w of ws) w();
      };
      const waitForFrameUpdate = () =>
        new Promise<void>((res) => {
          frameWaiters.push(res);
        });

      let trackedCount = 0;

      const runExtractor = async () => {
        const MAX_LOOKAHEAD = 30; // soft cap on extracted-but-not-yet-tracked
        try {
          if (hasNativeTimestampedVideoReader()) {
            try {
              const info = await startTimestampedVideoReader(
                videoUri,
                FRAME_INTERVAL_MS,
                MAX_ANALYZED_DURATION_SEC
              );
              nativeReaderSessionId = info.sessionId;
              analyzedVideoDurationMs = info.durationMs;
              expectedFrameCount = Math.min(
                MAX_FRAMES,
                Math.max(1, Math.ceil(info.durationMs / FRAME_INTERVAL_MS))
              );
              sourceFrameRate = info.sourceFrameRate || FPS;
              imageWidth = info.width;
              imageHeight = info.height;
              frameTimestampSource = "native";

              let done = false;
              while (!done && !cancelledRef.current && !stopExtraction) {
                while (
                  extracted.length - trackedCount > MAX_LOOKAHEAD &&
                  !cancelledRef.current &&
                  !stopExtraction
                ) {
                  await new Promise((resolve) => setTimeout(resolve, 50));
                }
                if (cancelledRef.current || stopExtraction) break;
                const batchStartedAt = Date.now();
                let batch;
                try {
                  batch = await readTimestampedVideoFrameBatch(
                    info.sessionId,
                    8
                  );
                } finally {
                  const batchMs = Date.now() - batchStartedAt;
                  extractionBatchCount++;
                  extractionBatchTotalMs += batchMs;
                  extractionBatchMaxMs = Math.max(
                    extractionBatchMaxMs,
                    batchMs
                  );
                }
                for (const frame of batch.frames) {
                  ownedTempUrisRef.current.add(frame.uri);
                  focalThumbnailUri ??= frame.uri;
                  extracted.push({
                    uri: frame.uri,
                    frameIndex: frame.frameIndex,
                    timeSec: frame.timestampSec,
                  });
                }
                done = batch.done;
                notifyFrames();
              }
              return;
            } catch (error) {
              // A missing method means this JavaScript bundle is running in an
              // older dev client. Only fall back before native decoding began;
              // mixing two timestamp sources in one measurement is forbidden.
              if (
                nativeReaderSessionId ||
                extracted.length > 0 ||
                isOperationTimeoutError(error)
              ) {
                extractionFailure =
                  error instanceof Error ? error.message : "Native frame read failed";
                if (isOperationTimeoutError(error)) extractionTimeoutCount++;
                addQualityIssue("frame-extraction-interrupted");
                stopExtraction = true;
                return;
              }
            }
          }

          const CONCURRENCY = 3;
          let consecutiveFails = 0;
          let stop = false;
          for (
            let base = 0;
            base < effectiveMaxFrames &&
            !stop &&
            !cancelledRef.current &&
            !stopExtraction;
            base += CONCURRENCY
          ) {
            while (
              extracted.length - trackedCount > MAX_LOOKAHEAD &&
              !cancelledRef.current &&
              !stopExtraction
            ) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            if (cancelledRef.current || stopExtraction) break;
            const indices: number[] = [];
            for (
              let k = 0;
              k < CONCURRENCY && base + k < effectiveMaxFrames;
              k++
            ) {
              indices.push(base + k);
            }
            const batchStartedAt = Date.now();
            const results = await Promise.all(
              indices.map(async (idx) => {
                try {
                  return await withTimeout(
                    VideoThumbnails.getThumbnailAsync(videoUri, {
                      time: idx * FRAME_INTERVAL_MS,
                      quality: 0.9,
                    }),
                    THUMBNAIL_EXTRACTION_TIMEOUT_MS,
                    "Video thumbnail extraction"
                  );
                } catch (error) {
                  if (isOperationTimeoutError(error)) extractionTimeoutCount++;
                  return null;
                }
              })
            );
            const batchMs = Date.now() - batchStartedAt;
            extractionBatchCount++;
            extractionBatchTotalMs += batchMs;
            extractionBatchMaxMs = Math.max(extractionBatchMaxMs, batchMs);
            for (let i = 0; i < results.length; i++) {
              const result = results[i];
              const originalIdx = indices[i];
              if (result) {
                consecutiveFails = 0;
                ownedTempUrisRef.current.add(result.uri);
                focalThumbnailUri ??= result.uri;
                extracted.push({
                  uri: result.uri,
                  frameIndex: originalIdx,
                  timeSec: (originalIdx * FRAME_INTERVAL_MS) / 1000,
                });
                if (imageWidth === 0 && result.width) {
                  imageWidth = result.width;
                  imageHeight = result.height ?? 0;
                }
              } else {
                consecutiveFails++;
                if (consecutiveFails >= 3) {
                  stop = true;
                  extractionFailure = "Three consecutive frame reads failed";
                  addQualityIssue("frame-extraction-interrupted");
                }
              }
            }
            notifyFrames();
          }
        } finally {
          extractionDone = true;
          notifyFrames();
        }
      };

      // Coordinate system + focal scaling depend on imageWidth/imageHeight,
      // which are set on the first successful extraction. Resolve them
      // lazily after at least one frame is in.
      let cx = 0;
      let cy = 0;
      let focalPx = DEFAULT_FOCAL_LENGTH_PX;
      let focalYPx = DEFAULT_FOCAL_LENGTH_PX;
      let focalSourceLabel = t("processing.focal_default");
      let focalSourceCode:
        | "intrinsics"
        | "capture"
        | "device"
        | "iphone-fallback"
        | "default" = "default";

      const tracking: TrackingData = { frames: [] };
      const ballProfiles = [{ id: ball.id, profile: ball.colorProfile }];
      const waterStripSamples: WaterStripSample[] = [];
      const seedTimeSec = Math.max(0, (ballSeed?.timeMs ?? 0) / 1000);
      const pendingFrameDeletions = new Set<Promise<void>>();
      let frameCleanupCount = 0;
      let frameCleanupTotalMs = 0;
      let frameCleanupMaxMs = 0;
      let trackingStartedAtMs = 0;
      let trackingEndedAtMs = 0;
      let analyzedFrameTimingCount = 0;
      let frameAnalysisTotalMs = 0;
      let frameAnalysisMaxMs = 0;
      let frameBase64TotalMs = 0;
      let frameBase64MaxMs = 0;
      let visionComputeTotalMs = 0;
      let visionComputeMaxMs = 0;
      let frameReadTimeoutCount = 0;
      let visionTimeoutCount = 0;
      let visionRecoveryAttemptCount = 0;
      let visionRecoveryCount = 0;
      let frameAnalysisInterruptedAt: number | undefined;

      const queueFrameDeletion = async (uri: string) => {
        const startedAt = Date.now();
        let task!: Promise<void>;
        task = deleteLocalFileQuietly(uri).finally(() => {
          const durationMs = Date.now() - startedAt;
          frameCleanupCount++;
          frameCleanupTotalMs += durationMs;
          frameCleanupMaxMs = Math.max(frameCleanupMaxMs, durationMs);
          ownedTempUrisRef.current.delete(uri);
          pendingFrameDeletions.delete(task);
        });
        pendingFrameDeletions.add(task);
        if (pendingFrameDeletions.size >= MAX_PENDING_FRAME_DELETIONS) {
          await Promise.race(pendingFrameDeletions);
        }
      };

      const flushFrameDeletions = async () => {
        while (pendingFrameDeletions.size > 0) {
          await Promise.all(Array.from(pendingFrameDeletions));
        }
      };

      const runTracker = async () => {
        trackingStartedAtMs = Date.now();
        let seedApplied = false;
        let hasPostSeedDetection = false;
        let f = 0;
        let consecutiveFrameErrors = 0;

        const seedUserSelection = async (
          actualFrameIndex: number,
          timeSec: number
        ) => {
          if (
            !ballSeed ||
            imageWidth <= 0 ||
            imageHeight <= 0
          ) {
            return;
          }
          // Frames before the selected seed time may have produced an
          // unassisted track. Reset prediction here so the user's chosen
          // position is authoritative for the remainder of the video.
          await resetTracking(webviewRef);
          const seedX =
            ballSeed.x * (imageWidth / Math.max(1, ballSeed.frameWidth));
          const seedY =
            ballSeed.y * (imageHeight / Math.max(1, ballSeed.frameHeight));
          const seedScale = imageWidth / Math.max(1, ballSeed.frameWidth);
          const seedDiameter =
            Number.isFinite(ballSeed.pixelDiameter) && ballSeed.pixelDiameter! > 0
              ? Math.max(3, ballSeed.pixelDiameter! * seedScale)
              : Math.max(8, Math.min(imageWidth, imageHeight) / 40);
          await seedTracking(
            webviewRef,
            ballSeed.id,
            seedX,
            seedY,
            seedDiameter,
            actualFrameIndex,
            timeSec
          );
          seedApplied = true;
        };

        const applyUserSeed = async (
          actualFrameIndex: number,
          timeSec: number
        ) => {
          if (seedApplied || !ballSeed || timeSec < seedTimeSec) return;
          await seedUserSelection(actualFrameIndex, timeSec);
        };

        const reseedLastDetection = async () => {
          await resetTracking(webviewRef);
          const lastDetection = tracking.frames[tracking.frames.length - 1];
          if (!lastDetection) return;
          await seedTracking(
            webviewRef,
            ball.id,
            lastDetection.x,
            lastDetection.y,
            lastDetection.pixelDiameter,
            lastDetection.frameIndex,
            lastDetection.timeSec
          );
        };

        const recoverVisionEngine = async (
          currentFrame: number,
          totalFrames?: number,
          recoveryFrame?: { actualFrameIndex: number; timeSec: number }
        ): Promise<boolean> => {
          while (
            visionRecoveryAttemptCount < MAX_VISION_RECOVERY_ATTEMPTS &&
            !cancelledRef.current
          ) {
            visionRecoveryAttemptCount++;
            setProcessingActivity(
              "recovering-engine",
              currentFrame,
              totalFrames
            );
            visionReadyRef.current = false;
            rejectPendingVisionRequests(
              new Error("Vision engine is restarting")
            );
            const target = webviewRef.current;
            if (!target) {
              visionFailureReasonRef.current = "Vision engine is unavailable";
              continue;
            }

            const readyPromise = waitForReady(VISION_RELOAD_TIMEOUT_MS);
            try {
              target.reload();
              await readyPromise;
              if (cancelledRef.current) return false;
              if (
                ballSeed &&
                recoveryFrame &&
                shouldReapplyUserSeedAfterRecovery({
                  seedApplied,
                  hasPostSeedDetection,
                  recoveryTimeSec: recoveryFrame.timeSec,
                  seedTimeSec,
                })
              ) {
                await seedUserSelection(
                  recoveryFrame.actualFrameIndex,
                  recoveryFrame.timeSec
                );
              } else {
                await reseedLastDetection();
              }
              visionReadyRef.current = true;
              visionFailureReasonRef.current = undefined;
              visionRecoveryCount++;
              addQualityIssue("vision-engine-recovered");
              return true;
            } catch (error) {
              visionReadyRef.current = false;
              visionFailureReasonRef.current =
                error instanceof Error ? error.message : "Vision recovery failed";
              cancelVisionEngineWaiters(
                error instanceof Error ? error : new Error("Vision recovery failed")
              );
            }
          }
          return false;
        };

        const currentActivityTotal = () =>
          extractionDone
            ? Math.max(extracted.length, 1)
            : expectedFrameCount;
        const currentProgressDenominator = () =>
          extractionDone
            ? Math.max(extracted.length, 1)
            : Math.max(expectedFrameCount ?? effectiveMaxFrames, extracted.length, 1);

        try {
          if (visionReadyRef.current) {
            try {
              await resetTracking(webviewRef);
            } catch (error) {
              visionReadyRef.current = false;
              visionFailureReasonRef.current =
                error instanceof Error ? error.message : "Vision reset failed";
            }
          }
          if (
            !visionReadyRef.current &&
            !(await recoverVisionEngine(1, currentActivityTotal()))
          ) {
            frameAnalysisInterruptedAt = 0;
            addQualityIssue("frame-analysis-interrupted");
            stopExtraction = true;
            notifyFrames();
            return;
          }

          while (!cancelledRef.current) {
            while (
              f >= extracted.length &&
              !extractionDone &&
              !cancelledRef.current
            ) {
              setProcessingActivity(
                "waiting-frame",
                f + 1,
                currentActivityTotal()
              );
              await waitForFrameUpdate();
            }
            if (cancelledRef.current) break;
            if (f >= extracted.length) break;

            const {
              uri,
              frameIndex: actualFrameIndex,
              timeSec,
            } = extracted[f];
            let detectionPayload:
              | Awaited<ReturnType<typeof detectBalls>>
              | undefined;
            let frameError: unknown;

            try {
              for (let attempt = 0; attempt < 2 && !detectionPayload; attempt++) {
                if (
                  !visionReadyRef.current &&
                  !(await recoverVisionEngine(
                    f + 1,
                    currentActivityTotal(),
                    { actualFrameIndex, timeSec }
                  ))
                ) {
                  frameError = new Error(
                    visionFailureReasonRef.current ?? "Vision recovery failed"
                  );
                  break;
                }

                try {
                  await applyUserSeed(actualFrameIndex, timeSec);
                  setProcessingActivity(
                    "analyzing-frame",
                    f + 1,
                    currentActivityTotal()
                  );
                  detectionPayload = await detectBalls(
                    webviewRef,
                    uri,
                    ballProfiles,
                    actualFrameIndex,
                    timeSec
                  );
                } catch (error) {
                  frameError = error;
                  if (isOperationTimeoutError(error)) {
                    frameReadTimeoutCount++;
                    break;
                  }
                  const shouldRecover =
                    isVisionRequestTimeoutError(error) ||
                    !visionReadyRef.current ||
                    (error instanceof Error &&
                      error.message.startsWith("Vision engine"));
                  if (!shouldRecover) break;
                  if (isVisionRequestTimeoutError(error)) visionTimeoutCount++;
                  visionReadyRef.current = false;
                  visionFailureReasonRef.current =
                    error instanceof Error ? error.message : "Vision request failed";
                  if (
                    !(await recoverVisionEngine(
                      f + 1,
                      currentActivityTotal(),
                      { actualFrameIndex, timeSec }
                    ))
                  ) {
                    break;
                  }
                }
              }

              if (detectionPayload) {
                consecutiveFrameErrors = 0;
                analyzedFrameTimingCount++;
                frameAnalysisTotalMs += detectionPayload.timing.totalMs;
                frameAnalysisMaxMs = Math.max(
                  frameAnalysisMaxMs,
                  detectionPayload.timing.totalMs
                );
                frameBase64TotalMs += detectionPayload.timing.base64ReadMs;
                frameBase64MaxMs = Math.max(
                  frameBase64MaxMs,
                  detectionPayload.timing.base64ReadMs
                );
                visionComputeTotalMs += detectionPayload.timing.visionMs;
                visionComputeMaxMs = Math.max(
                  visionComputeMaxMs,
                  detectionPayload.timing.visionMs
                );

                for (const strip of detectionPayload.stripSignals) {
                  if (strip.ballId !== ball.id) continue;
                  for (const sample of strip.samples) {
                    waterStripSamples.push({
                      frameIndex: actualFrameIndex,
                      timeSec,
                      regionId: sample.regionId,
                      angleDeg: sample.angleDeg,
                      brightness: sample.brightness,
                      rawBrightness: sample.rawBrightness,
                      globalBrightness: sample.globalBrightness,
                      edgeEnergy: sample.edgeEnergy,
                      contrast: sample.contrast,
                      usableFraction: sample.usableFraction,
                      registrationX: sample.registrationX,
                      registrationY: sample.registrationY,
                      registrationConfidence: sample.registrationConfidence,
                      tetherMaskedFraction: sample.tetherMaskedFraction,
                      staticMaskedFraction: sample.staticMaskedFraction,
                    });
                  }
                }
                for (const result of detectionPayload.results) {
                  if (result.detection) {
                    if (seedApplied && timeSec >= seedTimeSec) {
                      hasPostSeedDetection = true;
                    }
                    tracking.frames.push({
                      frameIndex: actualFrameIndex,
                      timeSec,
                      x: result.detection.x,
                      y: result.detection.y,
                      pixelDiameter: result.detection.pixelDiameter,
                      confidence: result.detection.confidence,
                      localizationUncertaintyPx:
                        result.detection.localizationUncertaintyPx,
                      radiusUncertaintyPx:
                        result.detection.radiusUncertaintyPx,
                      circularity: result.detection.circularity,
                      circleResidualPx: result.detection.circleResidualPx,
                    });
                  }
                }
              } else {
                consecutiveFrameErrors++;
                console.log(
                  "Frame " + f + " error:",
                  frameError instanceof Error ? frameError.message : frameError
                );
              }
            } finally {
              if (uri !== focalThumbnailUri) {
                await queueFrameDeletion(uri);
              }
            }

            if (
              !detectionPayload &&
              (consecutiveFrameErrors >= MAX_CONSECUTIVE_FRAME_ERRORS ||
                !visionReadyRef.current)
            ) {
              frameAnalysisInterruptedAt = actualFrameIndex;
              addQualityIssue("frame-analysis-interrupted");
              stopExtraction = true;
              notifyFrames();
              break;
            }

            f++;
            trackedCount = f;

            // Re-render only every five completed frames. The separate
            // activity heartbeat continues once per second while one frame is
            // slow, so a live operation never looks indistinguishable from a
            // frozen screen.
            if (f % 5 === 0 && !cancelledRef.current) {
              const denom = currentProgressDenominator();
              setProgress(20 + Math.min(60, (f / denom) * 60));
              setStatus(
                extractionDone
                  ? t("processing.tracking_progress", {
                      current: f,
                      total: extracted.length,
                    })
                  : t("processing.tracking_progress_unknown", { current: f })
              );
            }
          }
        } finally {
          trackingEndedAtMs = Date.now();
          await flushFrameDeletions();
        }
      };

      await Promise.all([runExtractor(), runTracker()]);
      if (cancelledRef.current) return;
      setProgress(80);
      setProcessingActivity(
        "finalizing",
        Math.max(1, trackedCount),
        Math.max(1, extracted.length)
      );

      const detectedFrames = tracking.frames.length;
      const averageTrackingConfidence =
        detectedFrames > 0
          ? tracking.frames.reduce((sum, frame) => sum + frame.confidence, 0) /
            detectedFrames
          : 0;
      let discardedPreSeedDetections = 0;
      if (ballSeed && seedTimeSec > 0) {
        const authoritativeFrames = tracking.frames.filter(
          (frame) => frame.timeSec >= seedTimeSec
        );
        discardedPreSeedDetections =
          tracking.frames.length - authoritativeFrames.length;
        tracking.frames = authoritativeFrames;
        const authoritativeWater = waterStripSamples.filter(
          (sample) => sample.timeSec >= seedTimeSec
        );
        waterStripSamples.splice(
          0,
          waterStripSamples.length,
          ...authoritativeWater
        );
      }
      const analysisDetectedFrames = tracking.frames.length;

      const commonDiagnosticDebug = (
        extra: Record<string, unknown> = {}
      ): Record<string, unknown> => ({
        processingDurationSec:
          Math.round(((Date.now() - processingStartedAtMs) / 1000) * 10) / 10,
        trackingDurationSec:
          trackingStartedAtMs > 0 && trackingEndedAtMs >= trackingStartedAtMs
            ? Math.round(
                ((trackingEndedAtMs - trackingStartedAtMs) / 1000) * 10
              ) / 10
            : undefined,
        averageFrameAnalysisMs:
          analyzedFrameTimingCount > 0
            ? Math.round(frameAnalysisTotalMs / analyzedFrameTimingCount)
            : undefined,
        maximumFrameAnalysisMs:
          analyzedFrameTimingCount > 0
            ? Math.round(frameAnalysisMaxMs)
            : undefined,
        averageFrameReadMs:
          analyzedFrameTimingCount > 0
            ? Math.round(frameBase64TotalMs / analyzedFrameTimingCount)
            : undefined,
        maximumFrameReadMs:
          analyzedFrameTimingCount > 0
            ? Math.round(frameBase64MaxMs)
            : undefined,
        averageVisionComputeMs:
          analyzedFrameTimingCount > 0
            ? Math.round(visionComputeTotalMs / analyzedFrameTimingCount)
            : undefined,
        maximumVisionComputeMs:
          analyzedFrameTimingCount > 0
            ? Math.round(visionComputeMaxMs)
            : undefined,
        averageExtractionBatchMs:
          extractionBatchCount > 0
            ? Math.round(extractionBatchTotalMs / extractionBatchCount)
            : undefined,
        maximumExtractionBatchMs:
          extractionBatchCount > 0
            ? Math.round(extractionBatchMaxMs)
            : undefined,
        averageFrameCleanupMs:
          frameCleanupCount > 0
            ? Math.round(frameCleanupTotalMs / frameCleanupCount)
            : undefined,
        maximumFrameCleanupMs:
          frameCleanupCount > 0 ? Math.round(frameCleanupMaxMs) : undefined,
        frameReadTimeoutCount,
        visionTimeoutCount,
        extractionTimeoutCount,
        visionRecoveryAttemptCount,
        visionRecoveryCount,
        visionTerminationCount: visionTerminationCountRef.current,
        frameAnalysisInterruptedAt,
        extractionFailure,
        ...(isFinite(analyzedVideoDurationMs) && analyzedVideoDurationMs > 0
          ? {
              recordingDurationSec:
                Math.round((analyzedVideoDurationMs / 1000) * 10) / 10,
            }
          : {}),
        frameRate: FPS,
        sourceFrameRate: Math.round(sourceFrameRate * 100) / 100,
        frameTimestampSource,
        segmentDurationSec: SEGMENT_SEC,
        extractedFrames: extracted.length,
        detectedFrames,
        usedFrames: tracking.frames.length,
        missingFrames: Math.max(0, extracted.length - detectedFrames),
        trackingCoverage:
          extracted.length > 0
            ? Math.round((detectedFrames / extracted.length) * 1000) / 1000
            : 0,
        averageTrackingConfidence:
          Math.round(averageTrackingConfidence * 1000) / 1000,
        physicalBallDiameter: ball.diameter,
        seedDiameterPx:
          Number.isFinite(ballSeed?.pixelDiameter) && ballSeed!.pixelDiameter! > 0
            ? Math.round(ballSeed!.pixelDiameter! * 10) / 10
            : undefined,
        focalPx: Math.round(focalPx),
        focalYPx: Math.round(focalYPx),
        principalPointX: Math.round(cx * 10) / 10,
        principalPointY: Math.round(cy * 10) / 10,
        focalSource: focalSourceLabel,
        focalSourceCode,
        intrinsicSampleCount:
          captureSidecar.calibration.length > 0
            ? captureSidecar.calibration.length
            : undefined,
        distortionCorrected:
          captureSidecar.distortionCorrected ??
          cameraMetadata?.distortionCorrected,
        sensorTimingSource:
          captureSidecar.timingSource ?? cameraMetadata?.sensorTimingSource,
        captureLens: cameraMetadata?.lensName,
        captureLensType: cameraMetadata?.lensType,
        captureFrameRate: cameraMetadata?.frameRate,
        focusLocked: cameraMetadata?.focusLocked,
        exposureLocked: cameraMetadata?.exposureLocked,
        whiteBalanceLocked: cameraMetadata?.whiteBalanceLocked,
        sensorSamples:
          captureSidecar.motion.length > 0
            ? captureSidecar.motion.length
            : motionRaw.length,
        recordingZoomFactor:
          Math.round(recordingZoomFactor * 100) / 100,
        geometryModel: "sphere-3d-per-frame",
        kh: Z_S,
        imageWidth,
        imageHeight,
        trackPath: tracking.frames
          .filter(
            (_, idx) =>
              idx %
                Math.max(1, Math.floor(tracking.frames.length / 180)) ===
              0
          )
          .map((frame) => ({
            x: Math.round(frame.x * 10) / 10,
            y: Math.round(frame.y * 10) / 10,
            d: Math.round(frame.pixelDiameter * 10) / 10,
            c: Math.round(frame.confidence * 100) / 100,
            f: frame.frameIndex,
          })),
        ...extra,
      });

      const finishDiagnosticOnly = async (options: {
        issue: MeasurementQualityIssue;
        T?: number;
        debug?: Record<string, unknown>;
      }) => {
        addQualityIssue(options.issue);
        const resultId = await saveMeasurementResult({
          analysisStatus: "diagnostic-only",
          qualityIssues: qualityIssues.slice(),
          ...(Number.isFinite(options.T) && options.T! > 0
            ? { T: options.T }
            : {}),
          points: [],
          debug: commonDiagnosticDebug({
            analysisFailureCode: options.issue,
            ...(options.debug ?? {}),
          }),
        });
        clearProcessingActivity();
        setProgress(100);
        setPhase("done");
        setStatus(t("processing.diagnostic_ready"));
        if (!cancelledRef.current) {
          (router as any).push({
            pathname: "/results",
            params: { resultId },
          });
        }
      };

      if (extracted.length < 4) {
        await finishDiagnosticOnly({
          issue: extractionFailure
            ? "frame-extraction-interrupted"
            : "too-few-frames",
        });
        return;
      }

      setExtractedFrameCount(extracted.length);

      // Coordinate system source of truth: detector outputs (x, y) in
      // thumbnail-pixel space, so cx/cy/f must live in that same space.
      // Prefer the timestamped sample-buffer intrinsic matrix from the exact
      // physical lens. Older payloads retain capture metadata, device-table,
      // and generic fallback paths.
      cx = imageWidth > 0 ? imageWidth / 2 : 0;
      cy = imageHeight > 0 ? imageHeight / 2 : 0;
      if (imageWidth > 0 && focalThumbnailUri) {
        const retainedUri = focalThumbnailUri;
        try {
          const firstIntrinsics = cameraIntrinsicsAt(
            captureSidecar.calibration,
            extracted[0]?.timeSec ?? 0,
            imageWidth,
            imageHeight
          );
          if (firstIntrinsics) {
            focalPx = firstIntrinsics.fx;
            focalYPx = firstIntrinsics.fy;
            cx = firstIntrinsics.cx;
            cy = firstIntrinsics.cy;
            focalSourceCode = "intrinsics";
            focalSourceLabel = t("processing.focal_intrinsics");
          } else if (
            cameraMetadata &&
            Number.isFinite(cameraMetadata.effectiveFocalPx) &&
            cameraMetadata.effectiveFocalPx > 0
          ) {
            const formatWidth = Math.max(1, cameraMetadata.formatWidth);
            const formatHeight = Math.max(1, cameraMetadata.formatHeight);
            const imageRatio = imageWidth / Math.max(1, imageHeight);
            const nativeRatio = formatWidth / formatHeight;
            const rotatedRatio = formatHeight / formatWidth;
            const orientedSourceWidth =
              Math.abs(imageRatio - rotatedRatio) <
              Math.abs(imageRatio - nativeRatio)
                ? formatHeight
                : formatWidth;
            focalPx =
              cameraMetadata.effectiveFocalPx *
              (imageWidth / orientedSourceWidth);
            focalYPx = focalPx;
            focalSourceCode = "capture";
            focalSourceLabel = t("processing.focal_capture");
          } else {
            const fl = await getFocalLengthPx(retainedUri, imageWidth);
            if (cancelledRef.current) return;
            focalPx = applyZoomToFocalLength(fl.focalPx, recordingZoomFactor);
            focalYPx = focalPx;
            focalSourceCode = fl.source;
            focalSourceLabel =
              fl.source === "device"
                ? t("processing.focal_device")
                : fl.source === "iphone-fallback"
                  ? t("processing.focal_iphone_fallback")
                  : t("processing.focal_default");
          }
          setStatus(focalSourceLabel);
        } finally {
          focalThumbnailUri = undefined;
          ownedTempUrisRef.current.delete(retainedUri);
          await deleteLocalFileQuietly(retainedUri);
        }
      } else {
        focalPx = DEFAULT_FOCAL_LENGTH_PX;
        focalYPx = focalPx;
        focalSourceLabel = t("processing.focal_default");
      }
      if (nativeReaderSessionId) {
        const sessionId = nativeReaderSessionId;
        nativeReaderSessionId = undefined;
        try {
          await closeTimestampedVideoReader(sessionId);
        } catch (error) {
          // Reader shutdown is cleanup. A timeout here must not discard an
          // otherwise usable measurement or its diagnostic result.
          console.warn(
            "Video reader cleanup failed:",
            error instanceof Error ? error.message : error
          );
        }
      }

      setTracking(tracking);

      if (tracking.frames.length === 0) {
        await finishDiagnosticOnly({ issue: "ball-not-found" });
        return;
      }

      setStatus(
        t("processing.ball_tracked", {
          color: ballColor,
          tracked: tracking.frames.length,
          total: extracted.length,
        })
      );

      // PHASE 3: Per-segment analysis. The video is sliced into configured
      // segment windows by frameIndex; each window fits amplitudes at the
      // globally selected component periods. Segment 1 acts as the reference
      // amplitude for each component downstream.
      setPhase("computing");
      setStatus(t("processing.analyzing_segments"));
      setProgress(85);
      clearProcessingActivity();

      // Drop trailing static detections — expo-video-thumbnails clamps
      // past video end, so the detector sees identical phantom frames.
      {
        let trimEnd = tracking.frames.length;
        while (trimEnd >= 2) {
          const a = tracking.frames[trimEnd - 1];
          const b = tracking.frames[trimEnd - 2];
          if (
            a.x === b.x &&
            a.y === b.y &&
            a.pixelDiameter === b.pixelDiameter
          ) {
            trimEnd--;
          } else {
            break;
          }
        }
        tracking.frames = tracking.frames.slice(0, trimEnd);
      }
      if (tracking.frames.length === 0) {
        await finishDiagnosticOnly({ issue: "ball-track-static" });
        return;
      }
      // Drop low-confidence detections before any analysis. Refine fallback
      // frames are deliberately below this cutoff so approximate low-res
      // diameters do not bias distance.
      const framesAfterTrim = tracking.frames.length;
      const strictConfidenceFrames = tracking.frames.filter(
        (frame) => frame.confidence >= STRICT_MIN_TRACKING_CONFIDENCE
      ).length;
      tracking.frames = tracking.frames.filter(
        (frame) => frame.confidence >= RELAXED_MIN_TRACKING_CONFIDENCE
      );
      const lowConfidenceRejected = framesAfterTrim - tracking.frames.length;
      if (tracking.frames.length > strictConfidenceFrames) {
        addQualityIssue("relaxed-tracking-confidence");
      }
      if (tracking.frames.length === 0) {
        await finishDiagnosticOnly({ issue: "low-tracking-confidence" });
        return;
      }

      const maxReasonableBallDiameterPx =
        imageWidth > 0 && imageHeight > 0
          ? Math.min(imageWidth, imageHeight) *
            MAX_REASONABLE_BALL_DIAMETER_FRAME_RATIO
          : Infinity;
      const framesAfterConfidence = tracking.frames.length;
      const relaxedSizeFrameCount = tracking.frames.filter(
        (frame) =>
          frame.pixelDiameter >= RELAXED_MIN_BALL_DIAMETER_PX &&
          frame.pixelDiameter < MIN_REASONABLE_BALL_DIAMETER_PX
      ).length;
      tracking.frames = tracking.frames.filter(
        (f) =>
          f.pixelDiameter >= RELAXED_MIN_BALL_DIAMETER_PX &&
          f.pixelDiameter <= maxReasonableBallDiameterPx
      );
      if (relaxedSizeFrameCount > 0) {
        addQualityIssue("relaxed-ball-size");
      }
      const unreasonableSizeRejected =
        framesAfterConfidence - tracking.frames.length;
      if (tracking.frames.length === 0) {
        await finishDiagnosticOnly({ issue: "invalid-ball-size" });
        return;
      }
      const postFilterFrames = tracking.frames.length;

      const median = (xs: number[]): number => {
        const s = [...xs].sort((a, b) => a - b);
        return s.length % 2 === 1
          ? s[(s.length - 1) / 2]
          : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
      };
      const inferredDurationMs =
        isFinite(analyzedVideoDurationMs) && analyzedVideoDurationMs > 0
          ? analyzedVideoDurationMs
          : extracted.length > 0
            ? (extracted[extracted.length - 1].timeSec + 1 / FPS) * 1000
            : (tracking.frames[tracking.frames.length - 1].timeSec +
                1 / FPS) *
              1000;
      const numSegments = completeSegmentCount(inferredDurationMs);

      type AnalysisFrame = TrackingData["frames"][number] & {
        verticalM: number;
        verticalSmoothedM: number;
        horizontalDistanceM: number;
        lateralM: number;
        relativeRangeUncertainty: number;
        yWave: number;
        smoothedPixD: number;
      };
      const framesByMeasurement: AnalysisFrame[][] = [];

      // Keep tracking continuously during the five-second move so the ball can
      // be reacquired at its new position. Every analysis operation is run
      // independently inside a 30-second measurement window, preventing the
      // pull itself (and its position jump) from entering the wave signal.
      for (let s = 0; s < numSegments; s++) {
        const { startSec, endSec } = measurementTimeBounds(s);
        const windowFrames = tracking.frames.filter(
          (frame) =>
            frame.timeSec >= startSec && frame.timeSec < endSec
        );

        let rejectedGeometryFrames = 0;
        const worldFrames = windowFrames.flatMap((frame) => {
          try {
            const orientation = orientationAt(frame.timeSec);
            const frameIntrinsics = cameraIntrinsicsAt(
              captureSidecar.calibration,
              frame.timeSec,
              imageWidth,
              imageHeight
            );
            const world = reconstructBallWorldPosition({
              xPx: frame.x,
              yPx: frame.y,
              pixelDiameter: frame.pixelDiameter,
              focalPx: frameIntrinsics?.fx ?? focalPx,
              focalYPx: frameIntrinsics?.fy ?? focalYPx,
              principalX: frameIntrinsics?.cx ?? cx,
              principalY: frameIntrinsics?.cy ?? cy,
              physicalDiameterM: ball.diameter,
              rollRad: orientation.roll,
              pitchDownRad: orientation.pitchDown,
              radiusUncertaintyPx: frame.radiusUncertaintyPx,
            });
            return [{
              ...frame,
              verticalM: world.verticalDownM,
              horizontalDistanceM: world.horizontalDistanceM,
              lateralM: world.lateralM,
              relativeRangeUncertainty: world.relativeRangeUncertainty,
            }];
          } catch {
            rejectedGeometryFrames++;
            return [];
          }
        });
        if (rejectedGeometryFrames > 0) {
          addQualityIssue("geometry-frame-rejections");
        }

        const cleanResult = filterCleanStationaryFrames(worldFrames);
        let cleanFrames = cleanResult.frames;
        if (
          cleanFrames.length < MIN_FIT_SAMPLES &&
          worldFrames.length >= MIN_FIT_SAMPLES
        ) {
          cleanFrames = worldFrames.filter(
            (frame) => frame.relativeRangeUncertainty <= 0.5
          );
          if (cleanFrames.length < MIN_FIT_SAMPLES) {
            cleanFrames = worldFrames;
          }
          addQualityIssue("relaxed-stationary-filter");
        }
        if (cleanFrames.length === 0) {
          framesByMeasurement.push([]);
          continue;
        }

        const verticalSmoothed = medianSmoothSamplesByTime(
          cleanFrames.map((frame) => ({
            frameIndex: frame.frameIndex,
            timeSec: frame.timeSec,
            y: frame.verticalM,
          })),
          FPS,
          POSITION_MEDIAN_WINDOW_SEC / 2
        );
        const waveSamples = bandPassSamples(
          verticalSmoothed,
          FPS,
          {
            fastSigmaSec: WAVE_FAST_FILTER_SIGMA_SEC,
            fastRadiusSec: WAVE_FAST_FILTER_RADIUS_SEC,
            slowSigmaSec: WAVE_SLOW_DRIFT_SIGMA_SEC,
            slowRadiusSec: WAVE_SLOW_DRIFT_RADIUS_SEC,
          }
        );
        const smoothedDiameter = medianSmoothSamplesByTime(
          cleanFrames.map((frame) => ({
            frameIndex: frame.frameIndex,
            timeSec: frame.timeSec,
            y: frame.pixelDiameter,
          })),
          FPS,
          DIAMETER_MEDIAN_WINDOW_SEC / 2
        );

        const analyzedFrames = cleanFrames.map((frame, idx) => ({
          ...frame,
          verticalSmoothedM: verticalSmoothed[idx].y,
          yWave: waveSamples[idx].y,
          smoothedPixD: smoothedDiameter[idx].y,
        }));
        const diameterCenter = median(
          analyzedFrames.map((frame) => frame.smoothedPixD)
        );
        const diameterMad = median(
          analyzedFrames.map((frame) =>
            Math.abs(frame.smoothedPixD - diameterCenter)
          )
        );
        const diameterCut = Math.max(0.5, 1.4826 * 2.5 * diameterMad);
        const diameterFilteredFrames = analyzedFrames.filter(
          (frame) =>
            Math.abs(frame.smoothedPixD - diameterCenter) <= diameterCut
        );
        if (
          diameterFilteredFrames.length < MIN_FIT_SAMPLES &&
          analyzedFrames.length >= MIN_FIT_SAMPLES
        ) {
          framesByMeasurement.push(analyzedFrames);
          addQualityIssue("relaxed-diameter-filter");
        } else {
          framesByMeasurement.push(diameterFilteredFrames);
        }
      }

      // The designated first hold is always the reference. A partial clean
      // portion is allowed, but a later hold must never silently replace it.
      const periodMeasurementIndex = 0;
      const periodFrames = framesByMeasurement[periodMeasurementIndex] ?? [];
      const referenceTemporalCoverage = assessTemporalCoverage(
        periodFrames.map((frame) => ({
          frameIndex: frame.frameIndex,
          timeSec: frame.timeSec,
          y: frame.yWave,
        })),
        FPS
      );
      if (
        periodFrames.length < WATER_STRIP_MIN_SAMPLES ||
        referenceTemporalCoverage.durationSec < WAVE_MIN_PERIOD_SEC * 2 ||
        referenceTemporalCoverage.coverage < MIN_SEGMENT_TRACKING_COVERAGE
      ) {
        addQualityIssue("weak-reference-coverage");
      }
      if (
        periodFrames.length < MIN_FIT_SAMPLES ||
        referenceTemporalCoverage.coverage < RELAXED_MIN_TRACKING_COVERAGE
      ) {
        await finishDiagnosticOnly({
          issue: "reference-track-unavailable",
          debug: {
            referenceCleanDurationSec:
              Math.round(referenceTemporalCoverage.durationSec * 10) / 10,
            referenceTemporalCoverage:
              Math.round(referenceTemporalCoverage.coverage * 1000) / 1000,
          },
        });
        return;
      }
      const referenceDiameterPx = median(
        periodFrames.map((frame) => frame.smoothedPixD)
      );
      const spectrumSamples = periodFrames.map((frame) => ({
        frameIndex: frame.frameIndex,
        timeSec: frame.timeSec,
        y: frame.yWave,
      }));
      let spectralComponents: ReturnType<typeof estimateDominantPeriods> = [];
      try {
        spectralComponents = estimateDominantPeriods(spectrumSamples, FPS, {
          minPeriodSec: WAVE_MIN_PERIOD_SEC,
          maxPeriodSec: WAVE_MAX_PERIOD_SEC,
          coarseStepSec: WAVE_PERIOD_STEP_SEC,
          maxComponents: 3,
          cycleWindowSec:
            referenceTemporalCoverage.durationSec *
            referenceTemporalCoverage.coverage,
          minCycleCount: MIN_COMPLETE_WAVE_CYCLES,
        });
      } catch {
        spectralComponents = [];
      }
      if (spectralComponents.length === 0) {
        addQualityIssue("relaxed-ball-period");
        try {
          spectralComponents = estimateDominantPeriods(spectrumSamples, FPS, {
            minPeriodSec: RELAXED_WAVE_MIN_PERIOD_SEC,
            maxPeriodSec: RELAXED_WAVE_MAX_PERIOD_SEC,
            coarseStepSec: WAVE_PERIOD_STEP_SEC,
            maxComponents: 3,
            cycleWindowSec: referenceTemporalCoverage.durationSec,
            minCycleCount: RELAXED_MIN_COMPLETE_WAVE_CYCLES,
            minConfidence: 0,
            fullConfidenceCycles: 3,
          });
        } catch {
          spectralComponents = [];
        }
      }
      const periodMeasurementBounds = measurementTimeBounds(
        periodMeasurementIndex
      );
      const acceptedReferenceFrameIndices = new Set(
        periodFrames.map((frame) => frame.frameIndex)
      );
      const referenceWaterStripSamples = waterStripSamples.filter(
        (sample) =>
          sample.timeSec >= periodMeasurementBounds.startSec &&
          sample.timeSec < periodMeasurementBounds.endSec &&
          acceptedReferenceFrameIndices.has(sample.frameIndex)
      );
      let usedRelaxedWaterSpectrum = false;
      const waterStripFits: WaterStripPeriodFit[] = Array.from(
        new Set(
          referenceWaterStripSamples.map(
            (sample) => sample.regionId + ":" + sample.angleDeg
          )
        )
      )
        .map((key) => {
          const separator = key.lastIndexOf(":");
          const regionId = key.slice(0, separator);
          const angleDeg = Number(key.slice(separator + 1));
          const angleSamples = referenceWaterStripSamples.filter(
            (sample) =>
              sample.regionId === regionId && sample.angleDeg === angleDeg
          );
          if (angleSamples.length < MIN_FIT_SAMPLES) return null;
          try {
            const filtered = bandPassSamples(
              angleSamples.map((sample) => ({
                frameIndex: sample.frameIndex,
                timeSec: sample.timeSec,
                y: sample.brightness,
              })),
              FPS,
              {
                fastSigmaSec: WAVE_FAST_FILTER_SIGMA_SEC,
                fastRadiusSec: WAVE_FAST_FILTER_RADIUS_SEC,
                slowSigmaSec: WAVE_SLOW_DRIFT_SIGMA_SEC,
                slowRadiusSec: WAVE_SLOW_DRIFT_RADIUS_SEC,
              }
            );
            let components = estimateDominantPeriods(filtered, FPS, {
              minPeriodSec: WAVE_MIN_PERIOD_SEC,
              maxPeriodSec: WAVE_MAX_PERIOD_SEC,
              coarseStepSec: WAVE_PERIOD_STEP_SEC,
              maxComponents: 3,
              cycleWindowSec:
                referenceTemporalCoverage.durationSec *
                referenceTemporalCoverage.coverage,
              minCycleCount: MIN_COMPLETE_WAVE_CYCLES,
              minConfidence: 0.05,
            });
            if (components.length === 0) {
              components = estimateDominantPeriods(filtered, FPS, {
                minPeriodSec: RELAXED_WAVE_MIN_PERIOD_SEC,
                maxPeriodSec: RELAXED_WAVE_MAX_PERIOD_SEC,
                coarseStepSec: WAVE_PERIOD_STEP_SEC,
                maxComponents: 3,
                cycleWindowSec: referenceTemporalCoverage.durationSec,
                minCycleCount: RELAXED_MIN_COMPLETE_WAVE_CYCLES,
                minConfidence: 0,
                fullConfidenceCycles: 3,
              });
              if (components.length > 0) usedRelaxedWaterSpectrum = true;
            }
            const component = components[0];
            if (!component) return null;
            const acceptedUsableFraction =
              angleSamples.reduce(
                (sum, sample) => sum + sample.usableFraction,
                0
              ) / angleSamples.length;
            const frameCoverage = Math.min(
              1,
              angleSamples.length / Math.max(1, periodFrames.length)
            );
            return {
              regionId,
              angleDeg,
              period: component.period,
              frequency: component.frequency,
              confidence: component.confidence,
              cycleCount: component.cycleCount,
              samples: angleSamples.length,
              meanUsableFraction: acceptedUsableFraction * frameCoverage,
              periodUncertaintySec: component.periodUncertaintySec,
              splitPeriodDifferenceSec: component.splitPeriodDifferenceSec,
            };
          } catch {
            return null;
          }
        })
        .filter(
          (
            fit
          ): fit is {
            regionId: string;
            angleDeg: number;
            period: number;
            frequency: number;
            confidence: number;
            cycleCount: number;
            samples: number;
            meanUsableFraction: number;
            periodUncertaintySec: number;
            splitPeriodDifferenceSec: number;
          } => fit !== null
        );
      let bestWaterStripFit = selectBestWaterStripFit(waterStripFits);
      if (!bestWaterStripFit) {
        bestWaterStripFit = selectRelaxedWaterStripFit(waterStripFits);
        if (bestWaterStripFit) addQualityIssue("relaxed-water-period");
      }
      if (usedRelaxedWaterSpectrum && bestWaterStripFit) {
        addQualityIssue("relaxed-water-period");
      }

      if (
        spectralComponents.length === 0 &&
        bestWaterStripFit &&
        spectrumSamples.length >= MIN_FIT_SAMPLES
      ) {
        try {
          const waterLockedFit = fitSineAtFrequency(
            spectrumSamples,
            FPS,
            bestWaterStripFit.frequency
          );
          if (waterLockedFit.amplitude > 0) {
            const cycleCount =
              referenceTemporalCoverage.durationSec /
              bestWaterStripFit.period;
            spectralComponents = [{
              period: bestWaterStripFit.period,
              frequency: bestWaterStripFit.frequency,
              amplitude: waterLockedFit.amplitude,
              power: waterLockedFit.amplitude ** 2,
              powerShare: 1,
              confidence:
                waterLockedFit.confidence *
                referenceTemporalCoverage.coverage,
              cycleCount,
              cycleConfidence: Math.min(1, cycleCount / 2),
              periodUncertaintySec:
                bestWaterStripFit.periodUncertaintySec ??
                WAVE_PERIOD_STEP_SEC,
              splitPeriodDifferenceSec:
                bestWaterStripFit.splitPeriodDifferenceSec ?? 0,
              temporalCoverage: referenceTemporalCoverage.coverage,
            }];
            addQualityIssue("water-supported-ball-period");
          }
        } catch {
          spectralComponents = [];
        }
      }

      if (spectralComponents.length === 0) {
        await finishDiagnosticOnly({
          issue: "period-unavailable",
          debug: {
            referenceDiameterPx:
              Math.round(referenceDiameterPx * 10) / 10,
            referenceCleanDurationSec:
              Math.round(referenceTemporalCoverage.durationSec * 10) / 10,
            referenceTemporalCoverage:
              Math.round(referenceTemporalCoverage.coverage * 1000) / 1000,
          },
        });
        return;
      }

      const ballComponent = spectralComponents[0];
      const ballPeriod = ballComponent.period;
      if (
        ballComponent.cycleCount < MIN_COMPLETE_WAVE_CYCLES
      ) {
        addQualityIssue("relaxed-ball-period");
      }
      const supportedWaterStripFits = bestWaterStripFit
        ? waterFitsSupportingSelection(waterStripFits, bestWaterStripFit)
        : [];
      const usableWaterFits =
        supportedWaterStripFits.length > 0
          ? supportedWaterStripFits
          : bestWaterStripFit
            ? [bestWaterStripFit]
            : [];
      const periodResolution = bestWaterStripFit
        ? selectJointCalculationPeriod(
            spectralComponents.map((component) => ({
              period: component.period,
              confidence: component.confidence,
              powerShare: component.powerShare,
              periodUncertaintySec: component.periodUncertaintySec,
            })),
            usableWaterFits.map((fit) => ({
              period: fit.period,
              confidence: fit.confidence * fit.meanUsableFraction,
              periodUncertaintySec: fit.periodUncertaintySec,
            }))
          )
        : {
            period: ballPeriod,
            differenceRatio: NaN,
            usedAverage: false,
            selectionMethod: "ball" as const,
            confidence: ballComponent.confidence * 0.6,
          };
      const calculationPeriod = periodResolution.period;
      const periodEvidenceDisagrees = Boolean(
        bestWaterStripFit &&
          !ballSpectrumAndStripPeriodAgree(
            spectralComponents.map((component) => component.period),
            bestWaterStripFit.period
          )
      );
      if (!bestWaterStripFit) {
        addQualityIssue("water-period-unavailable");
      } else if (periodEvidenceDisagrees) {
        addQualityIssue("period-disagreement");
      }
      let diagnosticPeriodCandidates: ReturnType<
        typeof estimateDiagnosticPeriodCandidates
      > = [];
      try {
        diagnosticPeriodCandidates = estimateDiagnosticPeriodCandidates(
          spectrumSamples,
          FPS,
          ballPeriod,
          {
            minPeriodSec: WAVE_MIN_PERIOD_SEC,
            maxPeriodSec: WAVE_MAX_PERIOD_SEC,
            coarseStepSec: WAVE_PERIOD_STEP_SEC,
            cycleWindowSec: SEGMENT_SEC,
            minCycleCount: MIN_COMPLETE_WAVE_CYCLES,
          }
        );
      } catch {
        // Diagnostics must never affect the selected calculation period.
        diagnosticPeriodCandidates = [];
      }
      const closestCalculationComponent = spectralComponents.reduce(
        (closest, component) =>
          Math.abs(component.period - calculationPeriod) <
          Math.abs(closest.period - calculationPeriod)
            ? component
            : closest
      );
      const rawCalculationComponents = [
        {
          ...closestCalculationComponent,
          period: calculationPeriod,
          frequency: 1 / calculationPeriod,
          confidence:
            periodResolution.confidence ?? spectralComponents[0].confidence,
        },
        ...spectralComponents.filter(
          (component) =>
            component !== closestCalculationComponent &&
            Math.abs(component.period - calculationPeriod) >= 0.5 &&
            periodDifferenceRatio(component.period, calculationPeriod) >= 0.08
        ),
      ].slice(0, 3);
      const calculationPower = rawCalculationComponents.reduce(
        (sum, component) => sum + component.powerShare,
        0
      );
      const calculationComponents = rawCalculationComponents.map(
        (component) => ({
          ...component,
          powerShare:
            calculationPower > 0
              ? component.powerShare / calculationPower
              : 1 / rawCalculationComponents.length,
        })
      );
      type SegmentComponent = {
        period: number;
        amplitudeM: number;
        weight: number;
        confidence: number;
      };
      type Segment = {
        measurementIndex: number;
        period: number;
        periodConf: number;
        amplitudeM: number;
        distanceM: number;
        frameIndex: number;
        medPixD: number;
        acceptedFrames: number;
        pitchDeg: number;
        rollDeg: number;
        cleanDurationSec: number;
        temporalCoverage: number;
        components: SegmentComponent[];
      };
      const segments: Segment[] = [];
      let referenceSupportedCalculationComponents:
        | typeof calculationComponents
        | undefined;

      for (let s = 0; s < numSegments; s++) {
        const segmentFrames = framesByMeasurement[s] ?? [];
        if (segmentFrames.length < MIN_FIT_SAMPLES) continue;
        const segmentTemporal = assessTemporalCoverage(
          segmentFrames.map((frame) => ({
            frameIndex: frame.frameIndex,
            timeSec: frame.timeSec,
            y: frame.yWave,
          })),
          FPS
        );
        const effectiveSegmentDurationSec =
          segmentTemporal.durationSec * segmentTemporal.coverage;
        const passesStrictSegmentEvidence =
          segmentFrames.length >= WATER_STRIP_MIN_SAMPLES &&
          segmentTemporal.coverage >= MIN_SEGMENT_TRACKING_COVERAGE &&
          effectiveSegmentDurationSec >= calculationPeriod * 1.5;
        if (
          segmentTemporal.coverage < RELAXED_MIN_TRACKING_COVERAGE ||
          effectiveSegmentDurationSec <
            calculationPeriod * RELAXED_SEGMENT_CYCLE_FRACTION
        ) {
          continue;
        }
        if (!passesStrictSegmentEvidence) {
          addQualityIssue("relaxed-segment-coverage");
        }

        // MAD-based outlier reject on pixel diameter: kill splash /
        // partial-occlusion frames before they bias either distance
        // (medPixD) or amplitude (fit residuals). 1.4826 × 2.5 ≈ 3.7σ
        // equivalent for normal-distributed noise; floor MAD at 0.5 px
        // to avoid over-pruning when the segment is genuinely tight.
        const segPixD = segmentFrames.map((frame) => frame.smoothedPixD);
        const medSeg = median(segPixD);
        const mad = median(segPixD.map((v) => Math.abs(v - medSeg)));
        const cut = Math.max(0.5, 1.4826 * 2.5 * mad);
        let filteredFrames = segmentFrames.filter(
          (frame) => Math.abs(frame.smoothedPixD - medSeg) <= cut
        );
        if (filteredFrames.length < MIN_FIT_SAMPLES) {
          filteredFrames = segmentFrames;
          addQualityIssue("relaxed-diameter-filter");
        }

        const segmentSamples = filteredFrames.map((frame) => ({
          frameIndex: frame.frameIndex,
          timeSec: frame.timeSec,
          y: frame.yWave,
        }));

        // A multi-sine model uses an offset, a drift, and two coefficients per
        // frequency. Sparse segments therefore fit only the strongest number
        // of components that the available samples can support.
        const maxComponentsForFrames = Math.max(
          1,
          Math.floor((segmentSamples.length - 3) / 2)
        );
        const availableCalculationComponents =
          s === 0
            ? calculationComponents
            : referenceSupportedCalculationComponents;
        if (!availableCalculationComponents?.length) continue;
        const segmentCalculationComponents =
          availableCalculationComponents.slice(0, maxComponentsForFrames);
        const segmentComponentFrequencies = segmentCalculationComponents.map(
          (component) => component.frequency
        );
        let fit;
        try {
          fit = fitMultiSineAtFrequencies(
            segmentSamples,
            FPS,
            segmentComponentFrequencies
          );
        } catch {
          continue;
        }

        const medPixD = median(
          filteredFrames.map((frame) => frame.smoothedPixD)
        );
        const angles = avgOrientationOverTimes(
          filteredFrames.map((frame) => frame.timeSec)
        );

        const components = fit.components.flatMap((component, idx) => {
          const sourceComponent = segmentCalculationComponents[idx];
          return Number.isFinite(component.amplitude) && component.amplitude > 0
            ? [{
                period: sourceComponent.period,
                amplitudeM: component.amplitude,
                weight: sourceComponent.powerShare,
                confidence: fit.confidence,
              }]
            : [];
        });
        if (s === 0) {
          referenceSupportedCalculationComponents =
            segmentCalculationComponents.filter((sourceComponent) =>
              components.some(
                (component) =>
                  Math.abs(component.period - sourceComponent.period) < 0.001
              )
            );
        }
        const amplitudeM = components[0]?.amplitudeM ?? 0;
        const distanceM = median(
          filteredFrames.map((frame) => frame.horizontalDistanceM)
        );
        if (
          !Number.isFinite(amplitudeM) ||
          amplitudeM <= 0 ||
          !Number.isFinite(distanceM) ||
          distanceM < 0
        ) {
          continue;
        }

        segments.push({
          measurementIndex: s,
          period: calculationPeriod,
          periodConf:
            fit.confidence * segmentCalculationComponents[0].powerShare,
          amplitudeM,
          distanceM,
          frameIndex: filteredFrames[0].frameIndex,
          medPixD,
          acceptedFrames: filteredFrames.length,
          pitchDeg: (angles.pitchDown * 180) / Math.PI,
          rollDeg: (angles.roll * 180) / Math.PI,
          cleanDurationSec: segmentTemporal.durationSec,
          temporalCoverage: segmentTemporal.coverage,
          components,
        });
      }

      const referenceSegment = segments.find(
        (segment) => segment.measurementIndex === 0
      );
      if (segments.length === 0 || !referenceSegment) {
        await finishDiagnosticOnly({
          issue: "reference-amplitude-unavailable",
          T: calculationPeriod,
          debug: {
            segmentCount: segments.length,
            referenceDiameterPx:
              Math.round(referenceDiameterPx * 10) / 10,
            referenceCleanDurationSec:
              Math.round(referenceTemporalCoverage.durationSec * 10) / 10,
            referenceTemporalCoverage:
              Math.round(referenceTemporalCoverage.coverage * 1000) / 1000,
            ballPeriod: {
              period: Math.round(ballComponent.period * 1000) / 1000,
              confidence:
                Math.round(ballComponent.confidence * 1000) / 1000,
              cycleCount: ballComponent.cycleCount,
              periodUncertaintySec: ballComponent.periodUncertaintySec,
              temporalCoverage: ballComponent.temporalCoverage,
              candidates: diagnosticPeriodCandidates.map((candidate) => ({
                period: Math.round(candidate.period * 1000) / 1000,
                confidence: Math.round(candidate.confidence * 1000) / 1000,
                cycleCount: candidate.cycleCount,
              })),
            },
            waterStrip: bestWaterStripFit
              ? {
                  angleDeg: bestWaterStripFit.angleDeg,
                  period: bestWaterStripFit.period,
                  confidence: bestWaterStripFit.confidence,
                  cycleCount: bestWaterStripFit.cycleCount,
                  samples: bestWaterStripFit.samples,
                  usableFraction: bestWaterStripFit.meanUsableFraction,
                  regionId: bestWaterStripFit.regionId,
                  supportingRegions: bestWaterStripFit.supportingRegions,
                }
              : null,
            calculationPeriod,
            periodSelectionMethod: periodResolution.selectionMethod,
            ...(Number.isFinite(periodResolution.differenceRatio)
              ? { periodDifferenceRatio: periodResolution.differenceRatio }
              : {}),
            periodAgreementLimit: BALL_STRIP_AGREEMENT_TOLERANCE,
          },
        });
        return;
      }

      if (segments.length < numSegments) {
        addQualityIssue("partial-segments");
      }

      setProgress(95);

      // Segment 1 is the offshore/reference window: T and As come from it,
      // and shoaling distances are reported relative to its anchor.
      const period = referenceSegment.period;
      const detectorPeriodConfidence =
        periodResolution.confidence ??
        (bestWaterStripFit
          ? combinePeriodConfidence(
              ballComponent.confidence,
              bestWaterStripFit.confidence,
              periodResolution.differenceRatio
            )
          : ballComponent.confidence * 0.6);
      const periodConfidence = Math.min(
        referenceSegment.periodConf,
        detectorPeriodConfidence
      );
      const refAmp = referenceSegment.amplitudeM;
      const anchorDist = referenceSegment.distanceM;
      if (!Number.isFinite(refAmp) || refAmp <= 0) {
        await finishDiagnosticOnly({
          issue: "reference-amplitude-unavailable",
          T: period,
          debug: {
            segmentCount: segments.length,
            calculationPeriod,
            periodSelectionMethod: periodResolution.selectionMethod,
          },
        });
        return;
      }
      const usedFrames = segments.reduce(
        (sum, segment) => sum + segment.acceptedFrames,
        0
      );
      const measurementEligibleFrames = tracking.frames.filter((frame) => {
        for (let index = 0; index < numSegments; index++) {
          const bounds = measurementTimeBounds(index);
          if (frame.timeSec >= bounds.startSec && frame.timeSec < bounds.endSec) {
            return true;
          }
        }
        return false;
      }).length;
      const cleanAnalysisFrames = framesByMeasurement.reduce(
        (sum, frames) => sum + frames.length,
        0
      );
      const movementFrames = Math.max(
        0,
        postFilterFrames - measurementEligibleFrames
      );
      const rejectedFrames = Math.max(
        0,
        analysisDetectedFrames - postFilterFrames +
          (measurementEligibleFrames - cleanAnalysisFrames)
      );
      const missingFrames = Math.max(0, extracted.length - detectedFrames);
      const leftoverFrames = Math.max(
        0,
        discardedPreSeedDetections +
          movementFrames +
          cleanAnalysisFrames -
          usedFrames
      );
      const legacyZoomRaw =
        typeof params.cameraZoom === "string"
          ? Number(params.cameraZoom)
          : NaN;

      const referenceComponents = referenceSegment.components;
      const referenceComponentPayloads = referenceComponents.map(
        (component) => ({
          period: component.period,
          amplitude: component.amplitudeM,
          weight: component.weight,
          confidence: component.confidence,
        })
      );
      const points = segments.map((s) => ({
        distance: Math.round((anchorDist - s.distanceM) * 10) / 10,
        amplitude: s.amplitudeM,
        period: s.period,
        periodConf: s.periodConf,
        components: attachReferenceComponentAmplitudes(
          s.components.map((component) => ({
            period: component.period,
            amplitude: component.amplitudeM,
            weight: component.weight,
            confidence: component.confidence,
          })),
          referenceComponentPayloads
        ),
      }));

      const componentSummary = (
        referenceSupportedCalculationComponents ?? calculationComponents
      )
        .map(
          (component) =>
            fmtNum(component.period, 1) +
            "s " +
            fmtNum(component.powerShare * 100, 0) +
            "%"
        )
        .join(", ");
      const selectedWaterDiagnosticSamples = bestWaterStripFit
        ? referenceWaterStripSamples.filter(
            (sample) =>
              sample.regionId === bestWaterStripFit.regionId &&
              sample.angleDeg === bestWaterStripFit.angleDeg
          )
        : [];
      const meanOptional = (
        values: (number | undefined)[]
      ): number | undefined => {
        const finite = values.filter(
          (value): value is number =>
            typeof value === "number" && Number.isFinite(value)
        );
        return finite.length > 0
          ? finite.reduce((sum, value) => sum + value, 0) / finite.length
          : undefined;
      };
      const debug = {
        ...(isFinite(analyzedVideoDurationMs) && analyzedVideoDurationMs > 0
          ? {
              recordingDurationSec:
                Math.round((analyzedVideoDurationMs / 1000) * 10) / 10,
            }
          : {}),
        analyzedDurationSec:
          Math.round(
            segments.reduce(
              (sum, segment) =>
                sum + segment.cleanDurationSec * segment.temporalCoverage,
              0
            ) * 10
          ) / 10,
        frameRate: FPS,
        sourceFrameRate: Math.round(sourceFrameRate * 100) / 100,
        frameTimestampSource,
        segmentDurationSec: SEGMENT_SEC,
        segmentCount: segments.length,
        extractedFrames: extracted.length,
        detectedFrames,
        usedFrames,
        missingFrames,
        rejectedFrames,
        leftoverFrames,
        trackingCoverage:
          extracted.length > 0
            ? Math.round((detectedFrames / extracted.length) * 1000) / 1000
            : 0,
        averageTrackingConfidence:
          Math.round(averageTrackingConfidence * 1000) / 1000,
        physicalBallDiameter: ball.diameter,
        seedDiameterPx:
          Number.isFinite(ballSeed?.pixelDiameter) && ballSeed!.pixelDiameter! > 0
            ? Math.round(ballSeed!.pixelDiameter! * 10) / 10
            : undefined,
        focalPx: Math.round(focalPx),
        focalYPx: Math.round(focalYPx),
        principalPointX: Math.round(cx * 10) / 10,
        principalPointY: Math.round(cy * 10) / 10,
        focalSource: focalSourceLabel,
        focalSourceCode,
        intrinsicSampleCount:
          captureSidecar.calibration.length > 0
            ? captureSidecar.calibration.length
            : undefined,
        distortionCorrected:
          captureSidecar.distortionCorrected ??
          cameraMetadata?.distortionCorrected,
        sensorTimingSource:
          captureSidecar.timingSource ?? cameraMetadata?.sensorTimingSource,
        captureLens: cameraMetadata?.lensName,
        captureLensType: cameraMetadata?.lensType,
        captureFrameRate: cameraMetadata?.frameRate,
        focusLocked: cameraMetadata?.focusLocked,
        exposureLocked: cameraMetadata?.exposureLocked,
        whiteBalanceLocked: cameraMetadata?.whiteBalanceLocked,
        referenceDiameterPx: Math.round(referenceDiameterPx * 10) / 10,
        referencePitchDeg:
          Math.round(referenceSegment.pitchDeg * 10) / 10,
        referenceRollDeg: Math.round(referenceSegment.rollDeg * 10) / 10,
        acceptedFrames: usedFrames,
        lowConfidenceRejected: lowConfidenceRejected + unreasonableSizeRejected,
        sensorSamples:
          captureSidecar.motion.length > 0
            ? captureSidecar.motion.length
            : motionRaw.length,
        recordingZoomFactor:
          Math.round(recordingZoomFactor * 100) / 100,
        ...(isFinite(legacyZoomRaw)
          ? {
              recordingZoomPercent: Math.round(
                Math.max(0, Math.min(1, legacyZoomRaw)) * 100
              ),
            }
          : {}),
        ballPeriod: {
          period: Math.round(ballComponent.period * 1000) / 1000,
          confidence: Math.round(ballComponent.confidence * 1000) / 1000,
          cycleCount: Math.floor(ballComponent.cycleCount),
          periodUncertaintySec:
            Math.round(ballComponent.periodUncertaintySec * 1000) / 1000,
          temporalCoverage:
            Math.round(ballComponent.temporalCoverage * 1000) / 1000,
          candidates: diagnosticPeriodCandidates.map((candidate) => ({
            period: Math.round(candidate.period * 1000) / 1000,
            confidence: Math.round(candidate.confidence * 1000) / 1000,
            cycleCount: Math.floor(candidate.cycleCount),
          })),
        },
        waterStrip:
          bestWaterStripFit !== null
            ? {
                angleDeg: bestWaterStripFit.angleDeg,
                period: Math.round(bestWaterStripFit.period * 100) / 100,
                confidence:
                  Math.round(bestWaterStripFit.confidence * 100) / 100,
                cycleCount: Math.floor(bestWaterStripFit.cycleCount),
                regionId: bestWaterStripFit.regionId,
                supportingRegions: bestWaterStripFit.supportingRegions,
                periodUncertaintySec: bestWaterStripFit.periodUncertaintySec,
                samples: bestWaterStripFit.samples,
                usableFraction:
                  Math.round(bestWaterStripFit.meanUsableFraction * 100) /
                  100,
                registrationConfidence: meanOptional(
                  selectedWaterDiagnosticSamples.map(
                    (sample) => sample.registrationConfidence
                  )
                ),
                registrationX: meanOptional(
                  selectedWaterDiagnosticSamples.map(
                    (sample) => sample.registrationX
                  )
                ),
                registrationY: meanOptional(
                  selectedWaterDiagnosticSamples.map(
                    (sample) => sample.registrationY
                  )
                ),
                tetherMaskedFraction: meanOptional(
                  selectedWaterDiagnosticSamples.map(
                    (sample) => sample.tetherMaskedFraction
                  )
                ),
                staticMaskedFraction: meanOptional(
                  selectedWaterDiagnosticSamples.map(
                    (sample) => sample.staticMaskedFraction
                  )
                ),
              }
            : null,
        calculationPeriod: Math.round(calculationPeriod * 1000) / 1000,
        usedAveragePeriod: false,
        periodSelectionMethod: periodResolution.selectionMethod,
        ...(Number.isFinite(periodResolution.differenceRatio)
          ? { periodDifferenceRatio: periodResolution.differenceRatio }
          : {}),
        periodAgreementLimit: BALL_STRIP_AGREEMENT_TOLERANCE,
        referenceAmplitude: Math.round(refAmp * 10000) / 10000,
        referenceCleanDurationSec:
          Math.round(referenceSegment.cleanDurationSec * 10) / 10,
        referenceTemporalCoverage:
          Math.round(referenceSegment.temporalCoverage * 1000) / 1000,
        geometryModel: "sphere-3d-per-frame",
        kh: Z_S,
        imageWidth,
        imageHeight,
        trackPath: tracking.frames
          .filter((_, idx) => idx % Math.max(1, Math.floor(tracking.frames.length / 180)) === 0)
          .map((frame) => ({
            x: Math.round(frame.x * 10) / 10,
            y: Math.round(frame.y * 10) / 10,
            d: Math.round(frame.pixelDiameter * 10) / 10,
            c: Math.round(frame.confidence * 100) / 100,
            f: frame.frameIndex,
          })),
      };
      if (periodEvidenceDisagrees) {
        // Contradictory independent period measurements are useful
        // diagnostics, but not sufficient evidence for a defensible depth.
        await finishDiagnosticOnly({
          issue: "period-disagreement",
          debug,
        });
        return;
      }
      const resultId = await saveMeasurementResult({
        analysisStatus: qualityIssues.length > 0 ? "low-quality" : "complete",
        ...(qualityIssues.length > 0
          ? { qualityIssues: qualityIssues.slice() }
          : {}),
        T: period,
        Tconf: periodConfidence,
        As: refAmp,
        points,
        debug,
      });
      let summary =
        t("processing.summary_segments_count", {
          sec: SEGMENT_SEC,
          count: segments.length,
        }) +
        "\n" +
        t("processing.summary_components_label", { summary: componentSummary }) +
        "\n" +
        t("processing.summary_reference", {
          period: fmtNum(period, 2),
          amp: fmtNum(refAmp * 100, 1),
          conf: fmtNum(periodConfidence * 100, 0),
        }) +
        "\n" +
        t("processing.summary_diagnostics", {
          focal: debug.focalPx,
          ball: debug.referenceDiameterPx,
          pitch: debug.referencePitchDeg,
          roll: debug.referenceRollDeg,
        });
      for (let si = 1; si < segments.length; si++) {
        summary +=
          "\n" +
          t("processing.summary_seg_row", {
            n: si + 1,
            period: fmtNum(segments[si].period, 2),
            amp: fmtNum(segments[si].amplitudeM * 100, 1),
            delta: points[si].distance,
          });
      }
      setResultSummary(summary);

      clearProcessingActivity();
      setProgress(100);
      setPhase("done");
      setStatus(
        segments.length === 1
          ? t("processing.done_segments_one", { count: segments.length })
          : t("processing.done_segments_other", { count: segments.length })
      );

      resultsTimerRef.current = setTimeout(() => {
        resultsTimerRef.current = null;
        if (cancelledRef.current) return;
        (router as any).push({
          pathname: "/results",
          params: {
            resultId,
          },
        });
      }, 2000);
    } catch (e) {
      if (cancelledRef.current) return;
      clearProcessingActivity();
      setPhase("error");
      setStatus(
        t("processing.error_prefix", {
          reason: e instanceof Error ? e.message : t("processing.unknown"),
        })
      );
    } finally {
      if (nativeReaderSessionId) {
        try {
          await closeTimestampedVideoReader(nativeReaderSessionId);
        } catch {}
        nativeReaderSessionId = undefined;
      }
      const uris = [
        ...ownedTempUrisRef.current,
        videoUri,
        motionUriParam,
        seedThumbnailUri,
      ];
      ownedTempUrisRef.current.clear();
      await deleteLocalFilesQuietly(uris);
    }
  }

  const progressWidth = Math.min(progress, 100) + "%";
  const activityStage = activitySnapshot
    ? t(`processing.activity_${activitySnapshot.stage.replace(/-/g, "_")}`)
    : undefined;
  const activityText =
    activitySnapshot && activityStage
      ? Number.isFinite(activitySnapshot.totalFrames)
        ? t("processing.activity_with_total", {
            current: activitySnapshot.currentFrame,
            total: activitySnapshot.totalFrames,
            stage: activityStage,
            seconds: activitySnapshot.elapsedSec,
          })
        : t("processing.activity_without_total", {
            current: activitySnapshot.currentFrame,
            stage: activityStage,
            seconds: activitySnapshot.elapsedSec,
          })
      : undefined;

  return (
    <View style={styles.container}>
      <WebView
        ref={webviewRef}
        source={{ html: VISION_ENGINE_HTML }}
        style={{ height: 0, width: 0, opacity: 0, position: "absolute" }}
        onMessage={onWebViewMsg}
        onContentProcessDidTerminate={() =>
          markVisionUnavailable(
            t("processing.vision_engine_terminated"),
            true
          )
        }
        onError={(event) => {
          event.preventDefault();
          markVisionUnavailable(
            event.nativeEvent.description ||
              t("processing.vision_engine_unavailable"),
            false
          );
        }}
        javaScriptEnabled
      />

      <View style={styles.content}>
        <View style={styles.iconWrap}>
          {phase === "error" ? (
            <Text style={styles.iconError}>✕</Text>
          ) : phase === "done" ? (
            <Text style={styles.iconDone}>✓</Text>
          ) : (
            <Text style={styles.iconSpin}>◎</Text>
          )}
        </View>

        <Text style={styles.title}>
          {phase === "init"
            ? t("processing.phase_init")
            : phase === "extracting"
            ? t("processing.phase_extracting")
            : phase === "tracking"
            ? t("processing.phase_tracking")
            : phase === "computing"
            ? t("processing.phase_computing")
            : phase === "done"
            ? t("processing.phase_done")
            : t("processing.phase_error")}
        </Text>

        <Text style={styles.status}>{status}</Text>
        {phase === "tracking" && activityText ? (
          <Text style={styles.activity}>{activityText}</Text>
        ) : null}

        {phase !== "error" && (
          <View style={styles.progressTrack}>
            <View
              style={[
                styles.progressFill,
                { width: progressWidth as any },
                phase === "done" && styles.progressDone,
              ]}
            />
          </View>
        )}

        {phase !== "error" && phase !== "done" && (
          <Text style={styles.percent}>{Math.round(progress)}%</Text>
        )}

        {tracking && ball && (
          <View style={styles.statsWrap}>
            <View style={styles.statRow}>
              <View style={[styles.statDot, { backgroundColor: ball.colorHex }]} />
              <Text style={styles.statName}>{t("ballRegister.color_" + ball.colorName)}</Text>
              <Text style={styles.statCount}>
                {tracking.frames.length}/{extractedFrameCount}
              </Text>
              <Text style={[styles.statConf, tracking.frames.length < 4 && styles.statWarn]}>
                {tracking.frames.length >= 4 ? t("processing.stat_ok") : t("processing.stat_low")}
              </Text>
            </View>
          </View>
        )}

        {phase === "done" && resultSummary.length > 0 && (
          <View style={styles.summaryBox}>
            <Text style={styles.summaryTxt}>{resultSummary}</Text>
          </View>
        )}

        {phase === "error" && (
          <Pressable onPress={() => router.back()} style={styles.retryBtn}>
            <Text style={styles.retryTxt}>{t("processing.retry")}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0a0e17" },
  content: {
    flex: 1, alignItems: "center", justifyContent: "center", padding: 32,
  },
  iconWrap: {
    width: 80, height: 80, borderRadius: 40,
    backgroundColor: "#111e2e", borderWidth: 1, borderColor: "#1e2d42",
    alignItems: "center", justifyContent: "center", marginBottom: 24,
  },
  iconSpin: { fontSize: 32, color: "#4fc3f7" },
  iconDone: { fontSize: 32, color: "#1D9E75" },
  iconError: { fontSize: 32, color: "#e24b4a" },
  title: {
    fontSize: 22, fontWeight: "700", color: "#e8f0fe",
    marginBottom: 8, textAlign: "center",
  },
  status: {
    fontSize: 14, color: "#7a8ba3", textAlign: "center",
    marginBottom: 24, lineHeight: 20, paddingHorizontal: 16,
  },
  activity: {
    color: "#8fc8e8",
    fontSize: 12,
    lineHeight: 17,
    marginTop: 8,
    textAlign: "center",
  },
  progressTrack: {
    width: "100%", height: 6, backgroundColor: "#1e2d42",
    borderRadius: 3, overflow: "hidden", marginBottom: 8,
  },
  progressFill: { height: "100%", backgroundColor: "#4fc3f7", borderRadius: 3 },
  progressDone: { backgroundColor: "#1D9E75" },
  percent: { fontSize: 13, color: "#5a7a9a", marginBottom: 24 },
  statsWrap: {
    width: "100%", backgroundColor: "#0e1825",
    borderWidth: 1, borderColor: "#1e2d42",
    borderRadius: 10, padding: 12, marginTop: 8,
  },
  statRow: {
    flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 6,
  },
  statDot: { width: 10, height: 10, borderRadius: 5 },
  statName: { color: "#c8d6e5", fontSize: 13, fontWeight: "500", flex: 1 },
  statCount: { color: "#5a7a9a", fontSize: 12 },
  statConf: { color: "#1D9E75", fontSize: 12, fontWeight: "600", width: 28, textAlign: "right" },
  statWarn: { color: "#ef9f27" },
  summaryBox: {
    width: "100%", backgroundColor: "#111e2e",
    borderWidth: 1, borderColor: "#1e2d42",
    borderRadius: 10, padding: 14, marginTop: 16,
  },
  summaryTxt: { color: "#7a8ba3", fontSize: 12, lineHeight: 18 },
  retryBtn: {
    marginTop: 20, borderWidth: 1, borderColor: "#1e2d42",
    borderRadius: 10, paddingVertical: 12, paddingHorizontal: 24,
  },
  retryTxt: { color: "#4fc3f7", fontSize: 14, fontWeight: "500" },
});
