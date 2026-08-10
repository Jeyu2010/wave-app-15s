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
  handleVisionMessage,
  detectBalls,
  resetTracking,
  seedTracking,
} from "../lib/visionEngine";
import {
  bandPassSamples,
  estimateDiagnosticPeriodCandidates,
  estimateDominantPeriods,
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
  BALL_STRIP_AGREEMENT_TOLERANCE,
  combinePeriodConfidence,
  MIN_COMPLETE_WAVE_CYCLES,
  MIN_WATER_STRIP_CONFIDENCE,
  periodDifferenceRatio,
  selectJointCalculationPeriod,
  selectBestWaterStripFit,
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
import { saveMeasurementResult } from "../lib/measurementResultStore";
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
const WAVE_PERIOD_STEP_SEC = 0.1;
const MIN_REASONABLE_BALL_DIAMETER_PX = 3;
const MAX_REASONABLE_BALL_DIAMETER_FRAME_RATIO = 0.35;
const WAVE_FAST_FILTER_SIGMA_SEC = 0.45;
const WAVE_FAST_FILTER_RADIUS_SEC = 1.35;
const WAVE_SLOW_DRIFT_SIGMA_SEC = 2;
const WAVE_SLOW_DRIFT_RADIUS_SEC = 6;
const WATER_STRIP_MIN_SAMPLES = samplesForDuration(
  WATER_STRIP_MIN_DURATION_SEC,
  FPS
);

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

export default function ProcessingScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const { t } = useTranslation();
  const webviewRef = useRef<WebView>(null);
  const pipelineStartedRef = useRef(false);
  const cancelledRef = useRef(false);
  const resultsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ownedTempUrisRef = useRef(new Set<string>());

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

  useEffect(() => {
    cancelledRef.current = false;
    const ownedTempUris = ownedTempUrisRef.current;
    return () => {
      cancelledRef.current = true;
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

  async function runPipeline() {
    let nativeReaderSessionId: string | undefined;
    try {
      if (cancelledRef.current) return;
      if (!ball) {
        setPhase("error");
        setStatus(t("processing.no_registered_ball"));
        return;
      }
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
      const effectiveMaxFrames =
        isFinite(analyzedVideoDurationMs) && analyzedVideoDurationMs > 0
          ? Math.min(
              MAX_FRAMES,
              Math.ceil(analyzedVideoDurationMs / FRAME_INTERVAL_MS)
            )
          : MAX_FRAMES;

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
              sourceFrameRate = info.sourceFrameRate || FPS;
              imageWidth = info.width;
              imageHeight = info.height;
              frameTimestampSource = "native";

              let done = false;
              while (!done && !cancelledRef.current) {
                while (
                  extracted.length - trackedCount > MAX_LOOKAHEAD &&
                  !cancelledRef.current
                ) {
                  await new Promise((resolve) => setTimeout(resolve, 50));
                }
                if (cancelledRef.current) break;
                const batch = await readTimestampedVideoFrameBatch(
                  info.sessionId,
                  8
                );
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
              if (nativeReaderSessionId || extracted.length > 0) throw error;
            }
          }

          const CONCURRENCY = 3;
          let consecutiveFails = 0;
          let stop = false;
          for (
            let base = 0;
            base < effectiveMaxFrames && !stop && !cancelledRef.current;
            base += CONCURRENCY
          ) {
            while (
              extracted.length - trackedCount > MAX_LOOKAHEAD &&
              !cancelledRef.current
            ) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            if (cancelledRef.current) break;
            const indices: number[] = [];
            for (
              let k = 0;
              k < CONCURRENCY && base + k < effectiveMaxFrames;
              k++
            ) {
              indices.push(base + k);
            }
            const results = await Promise.all(
              indices.map(async (idx) => {
                try {
                  return await VideoThumbnails.getThumbnailAsync(videoUri, {
                    time: idx * FRAME_INTERVAL_MS,
                    quality: 0.9,
                  });
                } catch {
                  return null;
                }
              })
            );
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
                if (consecutiveFails >= 3 && extracted.length > 0) {
                  stop = true;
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

      const runTracker = async () => {
        // Reset motion prediction before the first frame.
        await resetTracking(webviewRef);
        let seedApplied = false;
        let f = 0;
        while (!cancelledRef.current) {
          while (
            f >= extracted.length &&
            !extractionDone &&
            !cancelledRef.current
          ) {
            await waitForFrameUpdate();
          }
          if (cancelledRef.current) break;
          if (f >= extracted.length) break;

          const {
            uri,
            frameIndex: actualFrameIndex,
            timeSec,
          } = extracted[f];
          if (
            !seedApplied &&
            ballSeed &&
            timeSec >= seedTimeSec &&
            imageWidth > 0 &&
            imageHeight > 0
          ) {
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
              Number.isFinite(ballSeed.pixelDiameter) &&
              ballSeed.pixelDiameter! > 0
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
          }
          try {
            const detectionPayload = await detectBalls(
              webviewRef,
              uri,
              ballProfiles,
              actualFrameIndex,
              timeSec
            );
            if (cancelledRef.current) break;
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
            for (const r of detectionPayload.results) {
              if (r.detection) {
                tracking.frames.push({
                  frameIndex: actualFrameIndex,
                  timeSec,
                  x: r.detection.x,
                  y: r.detection.y,
                  pixelDiameter: r.detection.pixelDiameter,
                  confidence: r.detection.confidence,
                  localizationUncertaintyPx:
                    r.detection.localizationUncertaintyPx,
                  radiusUncertaintyPx: r.detection.radiusUncertaintyPx,
                  circularity: r.detection.circularity,
                  circleResidualPx: r.detection.circleResidualPx,
                });
              }
            }
          } catch (e) {
            console.log(
              "Frame " + f + " error:",
              e instanceof Error ? e.message : e
            );
          } finally {
            if (uri !== focalThumbnailUri) {
              ownedTempUrisRef.current.delete(uri);
              await deleteLocalFileQuietly(uri);
            }
          }

          f++;
          trackedCount = f;

          // Throttle UI updates — re-rendering on every frame dominates
          // when detection is fast.
          if (f % 5 === 0 && !cancelledRef.current) {
            const denom = extractionDone
              ? Math.max(extracted.length, 1)
              : Math.max(extracted.length, MAX_FRAMES * 0.2);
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
      };

      await Promise.all([runExtractor(), runTracker()]);
      if (cancelledRef.current) return;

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

      if (extracted.length < 4) {
        setPhase("error");
        setStatus(
          t("processing.too_few_frames", { count: extracted.length })
        );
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
        await closeTimestampedVideoReader(nativeReaderSessionId);
        nativeReaderSessionId = undefined;
      }

      setTracking(tracking);

      if (tracking.frames.length === 0) {
        setPhase("error");
        setStatus(t("processing.ball_not_found"));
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
        setPhase("error");
        setStatus(
          t("processing.ball_not_moving", { color: ballColor })
        );
        return;
      }
      // Drop low-confidence detections before any analysis. Refine fallback
      // frames are deliberately below this cutoff so approximate low-res
      // diameters do not bias distance.
      const MIN_CONFIDENCE = 0.2;
      const framesAfterTrim = tracking.frames.length;
      tracking.frames = tracking.frames.filter(
        (f) => f.confidence >= MIN_CONFIDENCE
      );
      const lowConfidenceRejected = framesAfterTrim - tracking.frames.length;
      if (tracking.frames.length === 0) {
        setPhase("error");
        setStatus(
          t("processing.low_confidence", { color: ballColor })
        );
        return;
      }

      const maxReasonableBallDiameterPx =
        imageWidth > 0 && imageHeight > 0
          ? Math.min(imageWidth, imageHeight) *
            MAX_REASONABLE_BALL_DIAMETER_FRAME_RATIO
          : Infinity;
      const framesAfterConfidence = tracking.frames.length;
      tracking.frames = tracking.frames.filter(
        (f) =>
          f.pixelDiameter >= MIN_REASONABLE_BALL_DIAMETER_PX &&
          f.pixelDiameter <= maxReasonableBallDiameterPx
      );
      const unreasonableSizeRejected =
        framesAfterConfidence - tracking.frames.length;
      if (tracking.frames.length === 0) {
        setPhase("error");
        setStatus(
          t("processing.low_confidence", { color: ballColor })
        );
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

        const worldFrames = windowFrames.map((frame) => {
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
          return {
            ...frame,
            verticalM: world.verticalDownM,
            horizontalDistanceM: world.horizontalDistanceM,
            lateralM: world.lateralM,
            relativeRangeUncertainty: world.relativeRangeUncertainty,
          };
        });

        const cleanFrames = filterCleanStationaryFrames(worldFrames).frames;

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
        framesByMeasurement.push(
          analyzedFrames.filter(
            (frame) =>
              Math.abs(frame.smoothedPixD - diameterCenter) <= diameterCut
          )
        );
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
        setPhase("error");
        setStatus(
          t("processing.no_segments", {
            color: ballColor,
            sec: SEGMENT_SEC,
          })
        );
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
      let spectralComponents: ReturnType<typeof estimateDominantPeriods>;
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
        setPhase("error");
        setStatus(t("processing.no_stable_periods"));
        return;
      }
      if (spectralComponents.length === 0) {
        setPhase("error");
        setStatus(t("processing.no_usable_periods"));
        return;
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
          if (angleSamples.length < WATER_STRIP_MIN_SAMPLES) return null;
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
            const components = estimateDominantPeriods(filtered, FPS, {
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
      const bestWaterStripFit = selectBestWaterStripFit(waterStripFits);
      const ballComponent = spectralComponents[0];
      const ballPeriod = ballComponent.period;
      if (
        ballComponent.cycleCount < MIN_COMPLETE_WAVE_CYCLES
      ) {
        setPhase("error");
        setStatus(t("processing.ball_period_detection_failed"));
        return;
      }
      if (
        !bestWaterStripFit ||
        bestWaterStripFit.confidence < MIN_WATER_STRIP_CONFIDENCE
      ) {
        setPhase("error");
        setStatus(t("processing.water_strip_detection_failed"));
        return;
      }
      const supportedWaterStripFits = waterFitsSupportingSelection(
        waterStripFits,
        bestWaterStripFit
      );
      const periodResolution = selectJointCalculationPeriod(
        spectralComponents.map((component) => ({
          period: component.period,
          confidence: component.confidence,
          powerShare: component.powerShare,
          periodUncertaintySec: component.periodUncertaintySec,
        })),
        supportedWaterStripFits.map((fit) => ({
          period: fit.period,
          confidence: fit.confidence * fit.meanUsableFraction,
          periodUncertaintySec: fit.periodUncertaintySec,
        }))
      );
      const calculationPeriod = periodResolution.period;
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
      const componentFrequencies = calculationComponents.map(
        (component) => component.frequency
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

      for (let s = 0; s < numSegments; s++) {
        const segmentFrames = framesByMeasurement[s];
        if (segmentFrames.length < WATER_STRIP_MIN_SAMPLES) continue;
        const segmentTemporal = assessTemporalCoverage(
          segmentFrames.map((frame) => ({
            frameIndex: frame.frameIndex,
            timeSec: frame.timeSec,
            y: frame.yWave,
          })),
          FPS
        );
        if (
          segmentTemporal.coverage < MIN_SEGMENT_TRACKING_COVERAGE ||
          segmentTemporal.durationSec * segmentTemporal.coverage <
            calculationPeriod * 1.5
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
        const filteredFrames = segmentFrames.filter(
          (frame) => Math.abs(frame.smoothedPixD - medSeg) <= cut
        );
        if (filteredFrames.length < WATER_STRIP_MIN_SAMPLES) continue;

        const segmentSamples = filteredFrames.map((frame) => ({
          frameIndex: frame.frameIndex,
          timeSec: frame.timeSec,
          y: frame.yWave,
        }));

        let fit;
        try {
          fit = fitMultiSineAtFrequencies(
            segmentSamples,
            FPS,
            componentFrequencies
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

        const components = fit.components.map((component, idx) => {
          const sourceComponent = calculationComponents[idx];
          return {
            period: sourceComponent.period,
            amplitudeM: component.amplitude,
            weight: sourceComponent.powerShare,
            confidence: fit.confidence,
          };
        });
        const amplitudeM = components[0]?.amplitudeM ?? 0;
        const distanceM = median(
          filteredFrames.map((frame) => frame.horizontalDistanceM)
        );

        segments.push({
          measurementIndex: s,
          period: calculationPeriod,
          periodConf: fit.confidence * calculationComponents[0].powerShare,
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
        setPhase("error");
        setStatus(
          t("processing.no_segments", {
            color: ballColor,
            sec: SEGMENT_SEC,
          })
        );
        return;
      }

      setProgress(95);

      // Segment 1 is the offshore/reference window: T and As come from it,
      // and shoaling distances are reported relative to its anchor.
      const period = referenceSegment.period;
      const detectorPeriodConfidence =
        periodResolution.confidence ??
        combinePeriodConfidence(
          ballComponent.confidence,
          bestWaterStripFit.confidence,
          periodResolution.differenceRatio
        );
      const periodConfidence = Math.min(
        referenceSegment.periodConf,
        detectorPeriodConfidence
      );
      const refAmp = referenceSegment.amplitudeM;
      const anchorDist = referenceSegment.distanceM;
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
      const points = segments.map((s) => ({
        distance: Math.round((anchorDist - s.distanceM) * 10) / 10,
        amplitude: s.amplitudeM,
        period: s.period,
        periodConf: s.periodConf,
        components: s.components.map((component, idx) => ({
          period: component.period,
          amplitude: component.amplitudeM,
          refAmplitude:
            referenceComponents[idx]?.amplitudeM ?? component.amplitudeM,
          weight: component.weight,
          confidence: component.confidence,
        })),
      }));

      const componentSummary = calculationComponents
        .map(
          (component) =>
            fmtNum(component.period, 1) +
            "s " +
            fmtNum(component.powerShare * 100, 0) +
            "%"
        )
        .join(", ");
      const selectedWaterDiagnosticSamples = referenceWaterStripSamples.filter(
        (sample) =>
          sample.regionId === bestWaterStripFit.regionId &&
          sample.angleDeg === bestWaterStripFit.angleDeg
      );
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
        periodDifferenceRatio: periodResolution.differenceRatio,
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

  return (
    <View style={styles.container}>
      <WebView
        ref={webviewRef}
        source={{ html: VISION_ENGINE_HTML }}
        style={{ height: 0, width: 0, opacity: 0, position: "absolute" }}
        onMessage={onWebViewMsg}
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
