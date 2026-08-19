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
  estimateDiagnosticPeriodCandidates,
  estimateDominantPeriods,
  fitSineAtFrequency,
  medianSmoothSamplesByTime,
  assessTemporalCoverage,
} from "../lib/signalAnalysis";
import {
  CameraCaptureMetadata,
} from "../lib/cameraZoom";
import { DEFAULT_FOCAL_LENGTH_PX, getFocalLengthPx } from "../lib/distanceCalc";
import { reconstructBallWorldPosition } from "../lib/ballGeometry";
import { dropRapidOutliers } from "../lib/sampleOutliers";
import {
  metresPerPixel,
  opticalDepthM,
  pixelAmplitudeToMetres,
  verticalImageSignal,
} from "../lib/verticalAmplitude";
import {
  cameraIntrinsicsAt,
  parseCaptureSidecar,
  synchronizedOrientationAt,
} from "../lib/captureCalibration";
import { filterCleanStationaryFrames } from "../lib/trackingQuality";
import {
  combinePeriodEstimates,
  MIN_COMPLETE_WAVE_CYCLES,
  PERIOD_AGREEMENT_TOLERANCE,
  type PeriodConsensus,
  type PeriodEstimate,
  type WaterCellPeriodFit,
} from "../lib/periodConsensus";
import { Z_S } from "../constants/physics";
import {
  ANALYSIS_FRAME_INTERVAL_MS,
  ANALYSIS_FRAME_RATE,
  ANALYSIS_SECTION_SEC,
  DIAMETER_MEDIAN_WINDOW_SEC,
  MAX_ANALYSIS_FRAMES,
  MIN_SEGMENT_TRACKING_COVERAGE,
  WATER_STRIP_MIN_DURATION_SEC,
  analysisFrameLimitForRecording,
  completeSegmentCount,
  measurementScheduleAt,
  measurementTimeBounds,
  samplesForDuration,
} from "../constants/measurement";
import {
  closeTimestampedVideoReader,
  hasNativeTimestampedVideoReader,
  readTimestampedVideoFrameBatch,
  startTimestampedVideoReader,
} from "../lib/videoFrameReader";
import { saveMeasurementResult } from "../lib/measurementResultStore";
import { applyZoomToFocalLength } from "../lib/zoomCalibration";
import {
  parseCircling2Selections,
  scaleSelectionToFrame,
  selectionForSection,
  type Circling2Selection,
} from "../lib/circling2";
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
const SEGMENT_SEC = ANALYSIS_SECTION_SEC;
// What the period sweep searches, so a fast motion is reported truthfully.
const MEASURE_MIN_PERIOD_SEC = 1.5;
const MEASURE_MAX_PERIOD_SEC = 15;
// What counts as a usable wave. Anything measured outside this is shown but
// left out of the depth calculation.
const WAVE_MIN_PERIOD_SEC = 3;
const WAVE_MAX_PERIOD_SEC = 10;
const WAVE_PERIOD_STEP_SEC = 0.1;
const RELAXED_MIN_BALL_DIAMETER_PX = 2;
const MAX_REASONABLE_BALL_DIAMETER_FRAME_RATIO = 0.35;
const RELAXED_MIN_TRACKING_CONFIDENCE = 0.05;
const RELAXED_MIN_TRACKING_COVERAGE = 0.08;
const MIN_FIT_SAMPLES = 6;
const RELAXED_SEGMENT_CYCLE_FRACTION = 0.5;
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
  brightness: number;
  contrast: number;
  saturation: number;
  hueShift: number;
  rn: number;
  gn: number;
  bn: number;
  usableFraction: number;
  baselineLuminance?: number;
  chromaDistance?: number;
  chromaStable?: boolean;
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
  // One Circling2 selection per complete analysis section, already converted
  // out of the editor's display zoom and into recorded-video pixels.
  const sectionSeeds: Circling2Selection[] = (() => {
    try {
      return typeof params.ballSeeds === "string"
        ? parseCircling2Selections(JSON.parse(params.ballSeeds))
        : [];
    } catch {
      return [];
    }
  })();
  // Sections 2+ are stored for the per-section tracker; today only the first
  // still seeds the single continuous track.
  const ballSeed = sectionSeeds[0] ?? null;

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
      const uris = [...ownedTempUris, videoUri, motionUriParam];
      ownedTempUris.clear();
      void deleteLocalFilesQuietly(uris);
    };
  }, [motionUriParam, videoUri]);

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
      let effectiveMaxFrames = hasKnownVideoDuration
        ? analysisFrameLimitForRecording(analyzedVideoDurationMs, FPS)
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
                effectiveMaxFrames / FPS
              );
              nativeReaderSessionId = info.sessionId;
              analyzedVideoDurationMs = info.durationMs;
              const assetFrameLimit = analysisFrameLimitForRecording(
                info.durationMs,
                FPS
              );
              if (assetFrameLimit > 0) {
                // The native reader was already bounded by the route/sidecar
                // duration when one was available, so never expand past that
                // configured range after inspecting the asset itself.
                effectiveMaxFrames = Math.min(
                  effectiveMaxFrames,
                  assetFrameLimit
                );
              }
              expectedFrameCount = Math.max(1, effectiveMaxFrames);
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
                let reachedFrameLimit = false;
                for (const frame of batch.frames) {
                  if (frame.frameIndex >= effectiveMaxFrames) {
                    reachedFrameLimit = true;
                    continue;
                  }
                  ownedTempUrisRef.current.add(frame.uri);
                  focalThumbnailUri ??= frame.uri;
                  extracted.push({
                    uri: frame.uri,
                    frameIndex: frame.frameIndex,
                    timeSec: frame.timestampSec,
                  });
                }
                done =
                  batch.done ||
                  reachedFrameLimit ||
                  extracted.length >= effectiveMaxFrames;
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
              // This path chooses its own frame times, so anchor/gap frames can
              // simply not be requested. Analysis windows open exactly on their
              // anchor (5, 35, 65...), so no anchor frame is ever skipped.
              const index = base + k;
              const frameTimeSec = (index * FRAME_INTERVAL_MS) / 1000;
              if (measurementScheduleAt(frameTimeSec).kind !== "measurement") {
                continue;
              }
              indices.push(index);
            }
            if (indices.length === 0) continue;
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
      // The engine holds each section's appearance profile from its anchor,
      // so frames only need to say which ball to look for.
      const ballProfiles = [{ id: ball.id }];
      const waterStripSamples: WaterStripSample[] = [];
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
      // Frames actually put through detection, and the anchor/gap frames that
      // were extracted but deliberately never analysed. Keeping these apart is
      // what stops a skipped gap frame from reading as a detection failure.
      let analysedFrameCount = 0;
      let gapFrameCount = 0;
      const analysedBySection: number[] = [];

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
        let activeSectionIndex: number | undefined;
        let f = 0;
        let consecutiveFrameErrors = 0;

        /** The Circling2 section a frame belongs to, or undefined in a gap. */
        const sectionAtTime = (
          timeSec: number
        ): Circling2Selection | undefined =>
          sectionSeeds.find((selection) => {
            const bounds = measurementTimeBounds(selection.sectionIndex);
            return timeSec >= bounds.startSec && timeSec < bounds.endSec;
          });

        /**
         * Installs one section's Circling2 anchor. PXD2, P2 and the appearance
         * profile all switch together, and the previous section's track state
         * is cleared so nothing carries across the gap.
         */
        const beginSection = async (
          selection: Circling2Selection,
          actualFrameIndex: number,
          timeSec: number
        ) => {
          if (imageWidth <= 0 || imageHeight <= 0) return;
          await resetTracking(webviewRef);
          const placement = scaleSelectionToFrame(
            selection,
            imageWidth,
            imageHeight
          );
          const seedDiameter =
            placement.pixelDiameter > 0
              ? Math.max(3, placement.pixelDiameter)
              : Math.max(8, Math.min(imageWidth, imageHeight) / 40);
          await seedTracking(
            webviewRef,
            ball.id,
            placement.x,
            placement.y,
            seedDiameter,
            actualFrameIndex,
            timeSec,
            selection.profile,
            selection.sectionIndex
          );
          activeSectionIndex = selection.sectionIndex;
          seedApplied = true;
          hasPostSeedDetection = false;
        };

        /** Re-enters the current section after an engine restart. */
        const reseedLastDetection = async () => {
          const selection =
            activeSectionIndex === undefined
              ? undefined
              : selectionForSection(sectionSeeds, activeSectionIndex);
          if (!selection) return;
          await resetTracking(webviewRef);
          const bounds = measurementTimeBounds(selection.sectionIndex);
          const lastDetection = tracking.frames
            .filter(
              (frame) =>
                frame.timeSec >= bounds.startSec &&
                frame.timeSec < bounds.endSec
            )
            .pop();
          const placement = scaleSelectionToFrame(
            selection,
            imageWidth,
            imageHeight
          );
          // PXD2 is fixed for the section, so a recovery keeps it even when it
          // resumes from the most recent tracked centre.
          await seedTracking(
            webviewRef,
            ball.id,
            lastDetection?.x ?? placement.x,
            lastDetection?.y ?? placement.y,
            Math.max(3, placement.pixelDiameter),
            lastDetection?.frameIndex ?? 0,
            lastDetection?.timeSec ?? bounds.startSec,
            selection.profile,
            selection.sectionIndex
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
              const recoverySection = recoveryFrame
                ? sectionAtTime(recoveryFrame.timeSec)
                : undefined;
              if (
                recoveryFrame &&
                recoverySection &&
                shouldReapplyUserSeedAfterRecovery({
                  seedApplied,
                  hasPostSeedDetection,
                  recoveryTimeSec: recoveryFrame.timeSec,
                  seedTimeSec: measurementTimeBounds(
                    recoverySection.sectionIndex
                  ).startSec,
                })
              ) {
                // Nothing was tracked in this section yet, so restart it from
                // its own anchor instead of an older section's last centre.
                await beginSection(
                  recoverySection,
                  recoveryFrame.actualFrameIndex,
                  recoveryFrame.timeSec
                );
              } else {
                await reseedLastDetection();
              }
              visionReadyRef.current = true;
              visionFailureReasonRef.current = undefined;
              visionRecoveryCount++;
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

            // Frames in an anchor/gap period belong to no section. They are
            // never analysed, so the ball being carried never enters a track.
            const frameSection = sectionAtTime(timeSec);
            if (!frameSection) {
              gapFrameCount++;
              await queueFrameDeletion(uri);
              f++;
              trackedCount = f;
              continue;
            }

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
                  if (frameSection.sectionIndex !== activeSectionIndex) {
                    await beginSection(
                      frameSection,
                      actualFrameIndex,
                      timeSec
                    );
                  }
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
                analysedFrameCount++;
                analysedBySection[frameSection.sectionIndex] =
                  (analysedBySection[frameSection.sectionIndex] ?? 0) + 1;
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
                      brightness: sample.brightness,
                      saturation: sample.saturation,
                      hueShift: sample.hueShift,
                      rn: sample.rn,
                      gn: sample.gn,
                      bn: sample.bn,
                      contrast: sample.contrast,
                      usableFraction: sample.usableFraction,
                      baselineLuminance: sample.baselineLuminance,
                      chromaDistance: sample.chromaDistance,
                      chromaStable: sample.chromaStable,
                    });
                  }
                }
                for (const result of detectionPayload.results) {
                  if (result.detection) {
                    hasPostSeedDetection = true;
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
      const discardedPreSeedDetections = 0;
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
        // Gap frames are extracted but never analysed by design, so detection
        // is measured against the frames that were actually looked at.
        analysedFrames: analysedFrameCount,
        gapFrames: gapFrameCount,
        detectedFrames,
        usedFrames: tracking.frames.length,
        missingFrames: Math.max(0, analysedFrameCount - detectedFrames),
        trackingCoverage:
          analysedFrameCount > 0
            ? Math.round((detectedFrames / analysedFrameCount) * 1000) / 1000
            : 0,
        averageTrackingConfidence:
          Math.round(averageTrackingConfidence * 1000) / 1000,
        physicalBallDiameter: ball.diameter,
        seedDiameterPx:
          ballSeed && ballSeed.pixelDiameter > 0
            ? Math.round(ballSeed.pixelDiameter * 10) / 10
            : undefined,
        circling2Sections: sectionSeeds.length,
        circling2AnchorsSec: sectionSeeds.map(
          (selection) => selection.anchorTimeSec
        ),
        circling2DiametersPx: sectionSeeds.map(
          (selection) => Math.round(selection.pixelDiameter * 10) / 10
        ),
        focalPx: Math.round(focalPx),
        focalYPx: Math.round(focalYPx),
        principalPointX: Math.round(cx * 10) / 10,
        principalPointY: Math.round(cy * 10) / 10,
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
        // Step 14: kept whole so it can later be compared against each
        // section's Circling2 profile, even though the tracker no longer uses it.
        circling1Profile: ball.colorProfile,
        circling2Profiles: sectionSeeds.map((selection) => ({
          section: selection.sectionIndex + 1,
          anchorTimeSec: selection.anchorTimeSec,
          pixelDiameter: Math.round(selection.pixelDiameter * 10) / 10,
          colorMean: selection.profile.foregroundColorMean?.map(
            (value) => Math.round(value)
          ),
          luminanceMean:
            selection.profile.foregroundLuminanceMean !== undefined
              ? Math.round(selection.profile.foregroundLuminanceMean)
              : undefined,
          huePeak: selection.profile.huePeak,
          satRange: selection.profile.measuredSatRange,
          valRange: selection.profile.measuredValRange,
        })),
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

      /**
       * Ends the run with whatever was measured. Analysis can stop short for
       * plenty of ordinary reasons, and the app reports the numbers it managed
       * to get rather than replacing them with a warning.
       */
      const finishWithAvailableResults = async (options?: {
        stoppedAt?: string;
        T?: number;
        debug?: Record<string, unknown>;
      }) => {
        const resultId = await saveMeasurementResult({
          ...(Number.isFinite(options?.T) && options!.T! > 0
            ? { T: options!.T }
            : {}),
          points: [],
          debug: commonDiagnosticDebug({
            ...(options?.stoppedAt ? { stoppedAt: options.stoppedAt } : {}),
            ...(options?.debug ?? {}),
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
        await finishWithAvailableResults({
          stoppedAt: extractionFailure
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
        await finishWithAvailableResults({ stoppedAt: "ball-not-found" });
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
        await finishWithAvailableResults({ stoppedAt: "ball-track-static" });
        return;
      }
      // Drop low-confidence detections before any analysis. Refine fallback
      // frames are deliberately below this cutoff so approximate low-res
      // diameters do not bias distance.
      tracking.frames = tracking.frames.filter(
        (frame) => frame.confidence >= RELAXED_MIN_TRACKING_CONFIDENCE
      );
      if (tracking.frames.length === 0) {
        await finishWithAvailableResults({
          stoppedAt: "low-tracking-confidence",
        });
        return;
      }

      const maxReasonableBallDiameterPx =
        imageWidth > 0 && imageHeight > 0
          ? Math.min(imageWidth, imageHeight) *
            MAX_REASONABLE_BALL_DIAMETER_FRAME_RATIO
          : Infinity;
      tracking.frames = tracking.frames.filter(
        (f) =>
          f.pixelDiameter >= RELAXED_MIN_BALL_DIAMETER_PX &&
          f.pixelDiameter <= maxReasonableBallDiameterPx
      );
      if (tracking.frames.length === 0) {
        await finishWithAvailableResults({ stoppedAt: "invalid-ball-size" });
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
      // Only sections the user anchored with Circling2 can be measured. The
      // decoder's duration can disagree with the recorder's by a fraction of a
      // second at a section boundary, so take the smaller of the two counts
      // rather than trusting either alone.
      const numSegments = Math.min(
        completeSegmentCount(inferredDurationMs),
        sectionSeeds.length
      );

      type AnalysisFrame = TrackingData["frames"][number] & {
        verticalM: number;
        horizontalDistanceM: number;
        qPx: number;
        lateralM: number;
        relativeRangeUncertainty: number;
        yWave: number;
        smoothedPixD: number;
      };
      const framesByMeasurement: AnalysisFrame[][] = [];
      /**
       * One fixed scale per section, taken from that section's Circling2
       * anchor. PXD2 and P2 never change inside a section, so neither do the
       * range and the metres-per-pixel used to convert its amplitude.
       */
      type SectionScale = {
        rollRad: number;
        pitchDownRad: number;
        rangeM: number;
        metresPerPixelAtBall: number;
        anchorDiameterPx: number;
      };
      const sectionScales: (SectionScale | undefined)[] = [];
      /** Samples dropped as rapid movement, per section, for reporting. */
      const rapidOutliersBySection: number[] = [];

      const buildSectionScale = (
        sectionIndex: number,
        orientation: Orientation
      ): SectionScale | undefined => {
        const selection = selectionForSection(sectionSeeds, sectionIndex);
        if (!selection || imageWidth <= 0 || imageHeight <= 0) return undefined;
        const placement = scaleSelectionToFrame(
          selection,
          imageWidth,
          imageHeight
        );
        if (!(placement.pixelDiameter > 0)) return undefined;
        const anchorIntrinsics = cameraIntrinsicsAt(
          captureSidecar.calibration,
          selection.anchorTimeSec,
          imageWidth,
          imageHeight
        );
        const sectionFocalX = anchorIntrinsics?.fx ?? focalPx;
        const sectionFocalY = anchorIntrinsics?.fy ?? focalYPx;
        const sectionCx = anchorIntrinsics?.cx ?? cx;
        const sectionCy = anchorIntrinsics?.cy ?? cy;
        try {
          // Sphere/angular-size geometry on the fixed PXD2 (step 12).
          const world = reconstructBallWorldPosition({
            xPx: placement.x,
            yPx: placement.y,
            pixelDiameter: placement.pixelDiameter,
            focalPx: sectionFocalX,
            focalYPx: sectionFocalY,
            principalX: sectionCx,
            principalY: sectionCy,
            physicalDiameterM: ball.diameter,
            rollRad: orientation.roll,
            pitchDownRad: orientation.pitchDown,
          });
          const focalGeometricPx = Math.sqrt(sectionFocalX * sectionFocalY);
          const depthM = opticalDepthM(
            world.rangeM,
            placement.x,
            placement.y,
            sectionCx,
            sectionCy,
            sectionFocalX,
            sectionFocalY
          );
          return {
            rollRad: orientation.roll,
            pitchDownRad: orientation.pitchDown,
            rangeM: world.rangeM,
            metresPerPixelAtBall: metresPerPixel(depthM, focalGeometricPx),
            anchorDiameterPx: placement.pixelDiameter,
          };
        } catch {
          return undefined;
        }
      };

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

        // "the fixed phone roll/pitch": one orientation for the whole section.
        const sectionOrientation = avgOrientationOverTimes(
          windowFrames.map((frame) => frame.timeSec)
        );
        sectionScales[s] = buildSectionScale(s, sectionOrientation);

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
              // Image motion projected onto real vertical, in pixels. This is
              // q(t); the world position below is kept only so the stationary
              // and splash filters can go on working in metres.
              qPx: verticalImageSignal(
                frame.x,
                frame.y,
                sectionOrientation.roll
              ),
              verticalM: world.verticalDownM,
              horizontalDistanceM: world.horizontalDistanceM,
              lateralM: world.lateralM,
              relativeRangeUncertainty: world.relativeRangeUncertainty,
            }];
          } catch {
            return [];
          }
        });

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
        }
        if (cleanFrames.length === 0) {
          framesByMeasurement.push([]);
          continue;
        }

        // The vertical image signal goes to the fit as measured. Only samples
        // that jumped away from their neighbours are dropped; nothing is
        // smoothed, so the fitted amplitude and period are the real ones.
        const rawWave = cleanFrames.map((frame) => ({
          frameIndex: frame.frameIndex,
          timeSec: frame.timeSec,
          y: frame.qPx,
        }));
        const waveRejection = dropRapidOutliers(rawWave, FPS);
        const waveSamples = waveRejection.samples;
        rapidOutliersBySection[s] = waveRejection.rejected;
        const smoothedDiameter = medianSmoothSamplesByTime(
          cleanFrames.map((frame) => ({
            frameIndex: frame.frameIndex,
            timeSec: frame.timeSec,
            y: frame.pixelDiameter,
          })),
          FPS,
          DIAMETER_MEDIAN_WINDOW_SEC / 2
        );

        // Outlier rejection removes samples, so the wave signal no longer
        // lines up with cleanFrames by position. Join on frame index and drop
        // the frames whose sample was rejected.
        const waveByFrame = new Map<number, number>(
          waveSamples.map((sample) => [sample.frameIndex, sample.y])
        );
        const analyzedFrames = cleanFrames.flatMap((frame, idx) => {
          const y = waveByFrame.get(frame.frameIndex);
          return y === undefined
            ? []
            : [
                {
                  ...frame,
                  yWave: y,
                  smoothedPixD: smoothedDiameter[idx].y,
                },
              ];
        });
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
      }
      if (
        periodFrames.length < MIN_FIT_SAMPLES ||
        referenceTemporalCoverage.coverage < RELAXED_MIN_TRACKING_COVERAGE
      ) {
        await finishWithAvailableResults({
          stoppedAt: "reference-track-unavailable",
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
      /** Strongest in-band component, else the strongest measured one. */
      const usableWaveComponent = <T extends { period: number }>(
        components: T[]
      ): T | undefined =>
        components.find(
          (component) =>
            component.period >= WAVE_MIN_PERIOD_SEC &&
            component.period <= WAVE_MAX_PERIOD_SEC
        ) ?? components[0];

      let spectralComponents: ReturnType<typeof estimateDominantPeriods> = [];
      try {
        spectralComponents = estimateDominantPeriods(spectrumSamples, FPS, {
          minPeriodSec: MEASURE_MIN_PERIOD_SEC,
          maxPeriodSec: MEASURE_MAX_PERIOD_SEC,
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

      /**
       * Water-cell period fits for one section. Each of the 2x2 ROI cells
       * carries its own brightness series, so every section produces up to
       * four independent water period estimates.
       */
      const waterFitsForSection = (
        sectionIndex: number,
        sectionFrames: AnalysisFrame[],
        coverage: { durationSec: number; coverage: number }
      ): WaterCellPeriodFit[] => {
      const periodMeasurementBounds = measurementTimeBounds(sectionIndex);
      const periodFrames = sectionFrames;
      const referenceTemporalCoverage = coverage;
      const acceptedReferenceFrameIndices = new Set(
        periodFrames.map((frame) => frame.frameIndex)
      );
      const referenceWaterStripSamples = waterStripSamples.filter(
        (sample) =>
          sample.timeSec >= periodMeasurementBounds.startSec &&
          sample.timeSec < periodMeasurementBounds.endSec &&
          acceptedReferenceFrameIndices.has(sample.frameIndex)
      );
      // One fit per grid cell: four independent water period estimates.
      const waterStripFits: WaterCellPeriodFit[] = Array.from(
        new Set(referenceWaterStripSamples.map((sample) => sample.regionId))
      )
        .map((regionId): WaterCellPeriodFit | null => {
          const angleSamples = referenceWaterStripSamples.filter(
            (sample) => sample.regionId === regionId
          );
          if (angleSamples.length < MIN_FIT_SAMPLES) return null;
          try {
            // Every appearance channel this cell can offer becomes its own
            // time series. A wave rolling through changes the cell's
            // brightness, its saturation, its hue and its colour balance, and
            // each of those is an independent look at the same passing wave.
            const CHANNELS = [
              ["brightness", (x: WaterStripSample) => x.brightness],
              ["saturation", (x: WaterStripSample) => x.saturation],
              ["hue", (x: WaterStripSample) => x.hueShift],
              ["r", (x: WaterStripSample) => x.rn],
              ["g", (x: WaterStripSample) => x.gn],
              ["b", (x: WaterStripSample) => x.bn],
            ] as const;

            const channelEstimates: PeriodEstimate[] = [];
            for (const [name, read] of CHANNELS) {
              // Same as the ball: measured values go to the fit, with only
              // samples that jumped away from their neighbours dropped.
              const filtered = dropRapidOutliers(
                angleSamples.map((sample) => ({
                  frameIndex: sample.frameIndex,
                  timeSec: sample.timeSec,
                  y: read(sample),
                })),
                FPS
              ).samples;
              if (filtered.length < MIN_FIT_SAMPLES) continue;
              let channelComponent;
              try {
                channelComponent = usableWaveComponent(
                  estimateDominantPeriods(filtered, FPS, {
                    minPeriodSec: MEASURE_MIN_PERIOD_SEC,
                    maxPeriodSec: MEASURE_MAX_PERIOD_SEC,
                    coarseStepSec: WAVE_PERIOD_STEP_SEC,
                    maxComponents: 3,
                    cycleWindowSec:
                      referenceTemporalCoverage.durationSec *
                      referenceTemporalCoverage.coverage,
                    minCycleCount: MIN_COMPLETE_WAVE_CYCLES,
                    minConfidence: 0.05,
                  })
                );
              } catch {
                continue;
              }
              if (!channelComponent) continue;
              channelEstimates.push({
                source: `${regionId}:${name}`,
                period: channelComponent.period,
                strength: channelComponent.confidence,
              });
            }

            // One period for the cell, from whichever channels agree. A
            // channel that saw nothing coherent — hue on flat grey water, for
            // instance — simply fails to join the agreeing group.
            const cellConsensus = combinePeriodEstimates(channelEstimates, {
              minPeriod: WAVE_MIN_PERIOD_SEC,
              maxPeriod: WAVE_MAX_PERIOD_SEC,
            }) ?? combinePeriodEstimates(channelEstimates);
            if (!cellConsensus) return null;
            const component = {
              period: cellConsensus.period,
              frequency: 1 / cellConsensus.period,
              // Averaging several agreeing channels is better evidence than
              // any one of them, so the cell's confidence is their mean.
              confidence:
                cellConsensus.strength / cellConsensus.accepted.length,
              cycleCount:
                (referenceTemporalCoverage.durationSec *
                  referenceTemporalCoverage.coverage) /
                cellConsensus.period,
              periodUncertaintySec: cellConsensus.spread * cellConsensus.period,
              splitPeriodDifferenceSec: 0,
              agreeingChannels: cellConsensus.accepted.length,
              channels: cellConsensus.accepted.map((item) => item.source),
            };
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
              period: component.period,
              frequency: component.frequency,
              confidence: component.confidence,
              cycleCount: component.cycleCount,
              samples: angleSamples.length,
              meanUsableFraction: acceptedUsableFraction * frameCoverage,
              periodUncertaintySec: component.periodUncertaintySec,
              splitPeriodDifferenceSec: component.splitPeriodDifferenceSec,
              agreeingChannels: component.agreeingChannels,
              channels: component.channels,
            };
          } catch {
            return null;
          }
        })
        .filter((fit): fit is WaterCellPeriodFit => fit !== null);
        return waterStripFits;
      };

      // Step 16 measures water in every section. Only section 1 feeds the
      // period selection today; step 17 is what combines the rest.
      const waterFitsBySection: WaterCellPeriodFit[][] = [];
      for (let s = 0; s < numSegments; s++) {
        const sectionFrames = framesByMeasurement[s] ?? [];
        if (sectionFrames.length < MIN_FIT_SAMPLES) {
          waterFitsBySection.push([]);
          continue;
        }
        waterFitsBySection.push(
          waterFitsForSection(
            s,
            sectionFrames,
            assessTemporalCoverage(
              sectionFrames.map((frame) => ({
                frameIndex: frame.frameIndex,
                timeSec: frame.timeSec,
                y: frame.yWave,
              })),
              FPS
            )
          )
        );
      }
      const waterStripFits = waterFitsBySection[periodMeasurementIndex] ?? [];
      const referenceWaterStripSamples = waterStripSamples.filter(
        (sample) =>
          sample.timeSec >=
            measurementTimeBounds(periodMeasurementIndex).startSec &&
          sample.timeSec <
            measurementTimeBounds(periodMeasurementIndex).endSec
      );

      /**
       * Step 17: the four grid-cell periods plus the ball period, combined
       * into one number. Strength is what each detector actually had to go on
       * — how well the sine fitted, and for water how much clean water the
       * cell could see.
       */
      const sectionPeriodEstimates = (
        sectionIndex: number,
        ballComponentForSection?: {
          period: number;
          confidence: number;
          powerShare: number;
        }
      ): PeriodEstimate[] => {
        const estimates: PeriodEstimate[] = (
          waterFitsBySection[sectionIndex] ?? []
        ).map((fit) => ({
          source: fit.regionId ?? "water",
          period: fit.period,
          strength: Math.max(
            0,
            fit.confidence * fit.meanUsableFraction
          ),
        }));
        if (ballComponentForSection) {
          estimates.push({
            source: "ball",
            period: ballComponentForSection.period,
            strength: Math.max(
              0,
              ballComponentForSection.confidence *
                ballComponentForSection.powerShare
            ),
          });
        }
        return estimates;
      };

      const ballComponent = usableWaveComponent(spectralComponents);
      const referenceEstimates = sectionPeriodEstimates(
        periodMeasurementIndex,
        ballComponent
      );
      const periodConsensus: PeriodConsensus | null = combinePeriodEstimates(
        referenceEstimates,
        { minPeriod: WAVE_MIN_PERIOD_SEC, maxPeriod: WAVE_MAX_PERIOD_SEC }
      );

      if (!periodConsensus) {
        await finishWithAvailableResults({
          stoppedAt: "period-unavailable",
          debug: {
            referenceDiameterPx: Math.round(referenceDiameterPx * 10) / 10,
            referenceCleanDurationSec:
              Math.round(referenceTemporalCoverage.durationSec * 10) / 10,
            referenceTemporalCoverage:
              Math.round(referenceTemporalCoverage.coverage * 1000) / 1000,
          },
        });
        return;
      }

      const ballPeriod = ballComponent?.period ?? periodConsensus.period;
      const calculationPeriod = periodConsensus.period;
      if (
        ballComponent &&
        ballComponent.cycleCount < MIN_COMPLETE_WAVE_CYCLES
      ) {
      }
      // Every section combines its own five numbers, so the reference result
      // can be read against the rest of the recording.
      const consensusBySection = framesByMeasurement.map((_frames, index) =>
        combinePeriodEstimates(
          sectionPeriodEstimates(index, index === 0 ? ballComponent : undefined),
          { minPeriod: WAVE_MIN_PERIOD_SEC, maxPeriod: WAVE_MAX_PERIOD_SEC }
        )
      );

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
      type Segment = {
        measurementIndex: number;
        period: number;
        periodConf: number;
        amplitudeM: number;
        amplitudePx: number;
        driftPxPerSec: number;
        rangeM: number;
        metresPerPixel: number;
        distanceM: number;
        frameIndex: number;
        medPixD: number;
        acceptedFrames: number;
        pitchDeg: number;
        rollDeg: number;
        cleanDurationSec: number;
        temporalCoverage: number;
      };
      const segments: Segment[] = [];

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
        if (
          segmentTemporal.coverage < RELAXED_MIN_TRACKING_COVERAGE ||
          effectiveSegmentDurationSec <
            calculationPeriod * RELAXED_SEGMENT_CYCLE_FRACTION
        ) {
          continue;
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
        }

        const segmentSamples = filteredFrames.map((frame) => ({
          frameIndex: frame.frameIndex,
          timeSec: frame.timeSec,
          y: frame.yWave,
        }));

        const scale = sectionScales[s];
        if (!scale) continue;
        // One agreed period for the whole measurement, so every section is
        // fitted at the same frequency and their amplitudes are comparable.
        let fit;
        try {
          fit = fitSineAtFrequency(
            segmentSamples,
            FPS,
            1 / calculationPeriod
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

        // Apx -> Am, using this section's fixed metres-per-pixel and the
        // camera-geometry correction for the downward tilt.
        const amplitudePx = Number.isFinite(fit.amplitude)
          ? fit.amplitude
          : 0;
        const amplitudeM = pixelAmplitudeToMetres(
          amplitudePx,
          scale.metresPerPixelAtBall,
          scale.pitchDownRad
        );
        // Step 12: the range comes from RD1, the fixed PXD2 and the focal
        // information, not from the per-frame tracked diameter.
        const distanceM = scale.rangeM;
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
          driftPxPerSec: Number.isFinite(fit.drift) ? fit.drift : 0,
          period: calculationPeriod,
          periodConf: fit.confidence,
          amplitudeM,
          amplitudePx,
          rangeM: scale.rangeM,
          metresPerPixel: scale.metresPerPixelAtBall,
          distanceM,
          frameIndex: filteredFrames[0].frameIndex,
          medPixD,
          acceptedFrames: filteredFrames.length,
          pitchDeg: (angles.pitchDown * 180) / Math.PI,
          rollDeg: (angles.roll * 180) / Math.PI,
          cleanDurationSec: segmentTemporal.durationSec,
          temporalCoverage: segmentTemporal.coverage,
        });
      }

      const referenceSegment = segments.find(
        (segment) => segment.measurementIndex === 0
      );
      if (segments.length === 0 || !referenceSegment) {
        await finishWithAvailableResults({
          stoppedAt: "reference-amplitude-unavailable",
          T: calculationPeriod,
          debug: {
            segmentCount: segments.length,
            referenceDiameterPx:
              Math.round(referenceDiameterPx * 10) / 10,
            referenceCleanDurationSec:
              Math.round(referenceTemporalCoverage.durationSec * 10) / 10,
            referenceTemporalCoverage:
              Math.round(referenceTemporalCoverage.coverage * 1000) / 1000,
            ballPeriod: ballComponent && {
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
            calculationPeriod,
            periodConsensus: {
              period: Math.round(periodConsensus.period * 1000) / 1000,
              spread: Math.round(periodConsensus.spread * 1000) / 1000,
              accepted: periodConsensus.accepted.map((estimate) => ({
                source: estimate.source,
                period: Math.round(estimate.period * 100) / 100,
                strength: Math.round(estimate.strength * 1000) / 1000,
              })),
              rejected: periodConsensus.rejected.map((estimate) => ({
                source: estimate.source,
                period: Math.round(estimate.period * 100) / 100,
                reason: estimate.reason,
                ratio: Math.round(estimate.ratioToConsensus * 100) / 100,
              })),
            },
            periodAgreementLimit: PERIOD_AGREEMENT_TOLERANCE,
          },
        });
        return;
      }


      setProgress(95);

      // Segment 1 is the offshore/reference window: T and As come from it,
      // and shoaling distances are reported relative to its anchor.
      const period = referenceSegment.period;
      // Confidence in T reflects how many independent estimates survived and
      // how tightly they agreed, not just how well one detector fitted.
      const consensusAgreement = Math.max(
        0,
        1 - periodConsensus.spread / PERIOD_AGREEMENT_TOLERANCE
      );
      const consensusBreadth = Math.min(
        1,
        periodConsensus.accepted.length / 3
      );
      const detectorPeriodConfidence =
        (periodConsensus.strength /
          Math.max(1e-6, periodConsensus.accepted.length)) *
        (0.5 + 0.25 * consensusAgreement + 0.25 * consensusBreadth);
      const periodConfidence = Math.min(
        1,
        Math.max(
          0,
          Math.min(referenceSegment.periodConf, detectorPeriodConfidence)
        )
      );
      const refAmp = referenceSegment.amplitudeM;
      const anchorDist = referenceSegment.distanceM;
      if (!Number.isFinite(refAmp) || refAmp <= 0) {
        await finishWithAvailableResults({
          stoppedAt: "reference-amplitude-unavailable",
          T: period,
          debug: {
            segmentCount: segments.length,
            calculationPeriod,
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

      const points = segments.map((s) => ({
        section: s.measurementIndex + 1,
        distance: Math.round((anchorDist - s.distanceM) * 10) / 10,
        amplitude: s.amplitudeM,
        rangeM: Math.round(s.rangeM * 100) / 100,
        period: s.period,
        periodConf: s.periodConf,
      }));

      const componentSummary = periodConsensus.accepted
        .map(
          (estimate) =>
            estimate.source + " " + fmtNum(estimate.period, 1) + "s"
        )
        .join(", ");
      // Water diagnostics now describe the whole 2x2 grid, not one chosen cell.
      const waterCellSamples = referenceWaterStripSamples;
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
      const resultSpecificDebug = {
        analyzedDurationSec:
          Math.round(
            segments.reduce(
              (sum, segment) =>
                sum + segment.cleanDurationSec * segment.temporalCoverage,
              0
            ) * 10
          ) / 10,
        segmentCount: segments.length,
        usedFrames,
        missingFrames,
        rejectedFrames,
        leftoverFrames,
        referenceDiameterPx: Math.round(referenceDiameterPx * 10) / 10,
        amplitudeModel: "fixed-pxd2-vertical-projection-unfiltered",
        waterRoiModel: "p2-centred-fifth-width-2x2",
        waterCellsBySection: waterFitsBySection.map((fits, index) => ({
          section: index + 1,
          cells: fits.length,
          periods: fits.map((fit) => Math.round(fit.period * 100) / 100),
          channels: fits.map((fit) => fit.agreeingChannels ?? 0),
        })),
        rangeModel: "sphere-angular-size-fixed-pxd2",
        // Per-section evidence, so a section's depth can be read against the
        // tracking that produced it rather than against a whole-run average.
        sectionDiagnostics: segments.map((segment) => {
          const bounds = measurementTimeBounds(segment.measurementIndex);
          const sectionDetections = tracking.frames.filter(
            (frame) =>
              frame.timeSec >= bounds.startSec && frame.timeSec < bounds.endSec
          );
          const analysed = analysedBySection[segment.measurementIndex] ?? 0;
          const consensus = consensusBySection[segment.measurementIndex];
          return {
            section: segment.measurementIndex + 1,
            analysed,
            detected: sectionDetections.length,
            detectionRate:
              analysed > 0
                ? Math.round((sectionDetections.length / analysed) * 1000) / 1000
                : 0,
            used: segment.acceptedFrames,
            meanConfidence:
              sectionDetections.length > 0
                ? Math.round(
                    (sectionDetections.reduce(
                      (sum, frame) => sum + frame.confidence,
                      0
                    ) /
                      sectionDetections.length) *
                      1000
                  ) / 1000
                : 0,
            coverage: Math.round(segment.temporalCoverage * 1000) / 1000,
            driftPxPerSec: Math.round(segment.driftPxPerSec * 100) / 100,
            rapidOutliers: rapidOutliersBySection[segment.measurementIndex] ?? 0,
            waterCells: (
              waterFitsBySection[segment.measurementIndex] ?? []
            ).length,
            droppedPeriods: (consensus?.rejected ?? []).map((estimate) => ({
              source: estimate.source,
              period: Math.round(estimate.period * 100) / 100,
              reason: estimate.reason,
            })),
          };
        }),
        sectionScales: segments.map((segment) => ({
          section: segment.measurementIndex + 1,
          rangeM: Math.round(segment.rangeM * 100) / 100,
          anchorDiameterPx:
            Math.round(
              (sectionScales[segment.measurementIndex]?.anchorDiameterPx ?? 0) *
                10
            ) / 10,
          metresPerPixel:
            Math.round(segment.metresPerPixel * 1e6) / 1e6,
          amplitudePx: Math.round(segment.amplitudePx * 100) / 100,
          amplitudeCm: Math.round(segment.amplitudeM * 1000) / 10,
          pitchDeg: Math.round(segment.pitchDeg * 10) / 10,
          rollDeg: Math.round(segment.rollDeg * 10) / 10,
        })),
        referencePitchDeg:
          Math.round(referenceSegment.pitchDeg * 10) / 10,
        referenceRollDeg: Math.round(referenceSegment.rollDeg * 10) / 10,
        ...(isFinite(legacyZoomRaw)
          ? {
              recordingZoomPercent: Math.round(
                Math.max(0, Math.min(1, legacyZoomRaw)) * 100
              ),
            }
          : {}),
        ballPeriod: ballComponent && {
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
          waterStripFits.length > 0
            ? {
                cells: waterStripFits.length,
                periods: waterStripFits.map(
                  (fit) => Math.round(fit.period * 100) / 100
                ),
                // Which appearance channels of each cell agreed on its period.
                channelsByCell: waterStripFits.map((fit) => ({
                  cell: fit.regionId,
                  agreeing: fit.agreeingChannels ?? 0,
                  channels: (fit.channels ?? []).map(
                    (name) => name.split(":")[1] ?? name
                  ),
                })),
                confidence:
                  Math.round(
                    (waterStripFits.reduce(
                      (sum, fit) => sum + fit.confidence,
                      0
                    ) /
                      waterStripFits.length) *
                      100
                  ) / 100,
                samples: waterStripFits.reduce(
                  (sum, fit) => sum + fit.samples,
                  0
                ),
                usableFraction:
                  Math.round(
                    (waterStripFits.reduce(
                      (sum, fit) => sum + fit.meanUsableFraction,
                      0
                    ) /
                      waterStripFits.length) *
                      100
                  ) / 100,
                baselineLuminance: meanOptional(
                  waterCellSamples.map((sample) => sample.baselineLuminance)
                ),
                chromaDistance: meanOptional(
                  waterCellSamples.map((sample) => sample.chromaDistance)
                ),
                chromaStableFraction:
                  waterCellSamples.length > 0
                    ? waterCellSamples.filter(
                        (sample) => sample.chromaStable !== false
                      ).length / waterCellSamples.length
                    : undefined,
              }
            : null,
        calculationPeriod: Math.round(calculationPeriod * 1000) / 1000,
        periodConsensus: {
          period: Math.round(periodConsensus.period * 1000) / 1000,
          spread: Math.round(periodConsensus.spread * 1000) / 1000,
          accepted: periodConsensus.accepted.map((estimate) => ({
            source: estimate.source,
            period: Math.round(estimate.period * 100) / 100,
            strength: Math.round(estimate.strength * 1000) / 1000,
          })),
          rejected: periodConsensus.rejected.map((estimate) => ({
            source: estimate.source,
            period: Math.round(estimate.period * 100) / 100,
            reason: estimate.reason,
            ratio: Math.round(estimate.ratioToConsensus * 100) / 100,
          })),
        },
        periodBySection: consensusBySection.map((consensus, index) => ({
          section: index + 1,
          period: consensus ? Math.round(consensus.period * 100) / 100 : null,
          accepted: consensus ? consensus.accepted.length : 0,
          rejected: consensus ? consensus.rejected.length : 0,
        })),
        periodAgreementLimit: PERIOD_AGREEMENT_TOLERANCE,
        referenceAmplitude: Math.round(refAmp * 10000) / 10000,
        referenceCleanDurationSec:
          Math.round(referenceSegment.cleanDurationSec * 10) / 10,
        referenceTemporalCoverage:
          Math.round(referenceSegment.temporalCoverage * 1000) / 1000,
      };
      const debug = commonDiagnosticDebug(resultSpecificDebug);
      // Disagreement between detectors is now resolved by the consensus rather
      // than blocking the run: an incompatible or harmonic estimate is thrown
      // out and recorded, and the survivors are averaged. A hard stop here
      // would defeat the point of measuring five signals.
      const resultId = await saveMeasurementResult({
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
      const uris = [...ownedTempUrisRef.current, videoUri, motionUriParam];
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
