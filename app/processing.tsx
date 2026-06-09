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
import { ColorProfile } from "../lib/ballDetector";
import {
  VISION_ENGINE_HTML,
  handleVisionMessage,
  detectBalls,
  resetTracking,
} from "../lib/visionEngine";
import {
  estimateDominantPeriods,
  fitMultiSineAtFrequencies,
  pixelToReal,
} from "../lib/signalAnalysis";
import {
  computeDistance,
  DEFAULT_FOCAL_LENGTH_PX,
  getFocalLengthPx,
} from "../lib/distanceCalc";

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

const FRAME_INTERVAL_MS = 100;
const MAX_FRAMES = 3000;
const FPS = 1000 / FRAME_INTERVAL_MS;
const SEGMENT_SEC = 20;
const SEGMENT_FRAMES = SEGMENT_SEC * FPS;
const SMOOTHING_RADIUS = 4;

type BallInfo = {
  id: number;
  colorProfile: ColorProfile;
  colorName: string;
  colorHex: string;
  diameter: number;
};

type TrackingData = {
  ballId: number;
  frames: {
    frameIndex: number;
    x: number;
    y: number;
    pixelDiameter: number;
    confidence: number;
  }[];
};

export default function ProcessingScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const webviewRef = useRef<WebView>(null);

  const videoUri = params.videoUri as string;
  const balls: BallInfo[] = JSON.parse(params.registeredBalls as string);

  // Lens zoom the user picked at record time. Old recordings without
  // this param default to 1× (main lens) for backwards compatibility.
  const lensZoomStr = params.lensZoom as string | undefined;
  const lensZoom = lensZoomStr ? parseFloat(lensZoomStr) : 1;
  const cameraLabel = (params.cameraLabel as string | undefined) ?? "1x Wide";
  const selectedLensName = params.selectedLens as string | undefined;
  const previewZoomRaw = params.previewZoom as string | undefined;
  const previewZoom = previewZoomRaw ? parseFloat(previewZoomRaw) : 0;

  const [status, setStatus] = useState("Preparing vision engine...");
  const [progress, setProgress] = useState(0);
  const [phase, setPhase] = useState<string>("init");

  const [frames, setFrames] = useState<string[]>([]);
  const [trackingResults, setTrackingResults] = useState<TrackingData[]>([]);
  const [resultSummary, setResultSummary] = useState("");
  const [engineReady, setEngineReady] = useState(false);

  function onWebViewMsg(event: any) {
    handleVisionMessage(event);

    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg.type === "ready") {
        setEngineReady(true);
      }
    } catch {}
  }

  useEffect(() => {
    if (engineReady) {
      runPipeline();
    }
  }, [engineReady]);

  async function runPipeline() {
    try {
      // Load motion buffer if recording captured one. Empty array =
      // no correction (every helper short-circuits to ZERO_ORIENTATION).
      const motionUri = params.motionUri as string | undefined;
      let motionRaw: MotionSample[] = [];
      if (motionUri) {
        try {
          const json = await FileSystem.readAsStringAsync(motionUri);
          motionRaw = JSON.parse(json);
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
      const motionAngles: { t: number; roll: number; pitchDown: number }[] = [];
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
          const roll = Math.atan2(imageG.x, -imageG.y);
          const pitchDown = Math.atan2(-gz, -imageG.y);
          motionAngles.push({ t: s.t, roll, pitchDown });
        }
      }

      function orientationAt(tMs: number): Orientation {
        if (motionAngles.length === 0) return ZERO_ORIENTATION;
        // Binary search for the two samples bracketing tMs.
        let lo = 0;
        let hi = motionAngles.length - 1;
        if (tMs <= motionAngles[lo].t) return motionAngles[lo];
        if (tMs >= motionAngles[hi].t) return motionAngles[hi];
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (motionAngles[mid].t <= tMs) lo = mid;
          else hi = mid;
        }
        const a = motionAngles[lo];
        const b = motionAngles[hi];
        const f = (tMs - a.t) / Math.max(1, b.t - a.t);
        return {
          roll: a.roll + f * (b.roll - a.roll),
          pitchDown: a.pitchDown + f * (b.pitchDown - a.pitchDown),
        };
      }

      function avgOrientationOverFrames(frameIndices: number[]): Orientation {
        if (motionAngles.length === 0 || frameIndices.length === 0) {
          return ZERO_ORIENTATION;
        }
        let sumRoll = 0;
        let sumPitch = 0;
        for (const fi of frameIndices) {
          const o = orientationAt(fi * FRAME_INTERVAL_MS);
          sumRoll += o.roll;
          sumPitch += o.pitchDown;
        }
        return {
          roll: sumRoll / frameIndices.length,
          pitchDown: sumPitch / frameIndices.length,
        };
      }

      // PHASES 1+2: Extract & track in parallel.
      // Producer runs `getThumbnailAsync` with concurrency 3 and pushes
      // URIs into `extracted` in order. Consumer pulls each URI as soon
      // as it lands and ships it through the WebView. Wall-clock collapses
      // from T_extract + T_track to ~max(T_extract, T_track).
      setPhase("tracking");
      setStatus("Extracting & tracking frames...");

      // Cap extraction to the actual recorded length when known —
      // expo-video-thumbnails clamps past video end instead of failing,
      // so without this we'd spend minutes extracting phantom duplicates.
      const videoDurationMsRaw = params.videoDurationMs as string | undefined;
      const videoDurationMs = videoDurationMsRaw
        ? parseFloat(videoDurationMsRaw)
        : NaN;
      const effectiveMaxFrames =
        isFinite(videoDurationMs) && videoDurationMs > 0
          ? Math.min(MAX_FRAMES, Math.ceil(videoDurationMs / FRAME_INTERVAL_MS))
          : MAX_FRAMES;

      let imageWidth = 0;
      let imageHeight = 0;
      // `frameIndex` is the original time-grid position
      // (idx * FRAME_INTERVAL_MS), preserved across extraction failures so
      // motion-correction lookups and segment boundaries don't skew when
      // individual thumbnails fail.
      const extracted: { uri: string; frameIndex: number }[] = [];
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
        const CONCURRENCY = 3;
        const MAX_LOOKAHEAD = 30; // soft cap on extracted-but-not-yet-tracked
        let consecutiveFails = 0;
        let stop = false;
        for (let base = 0; base < effectiveMaxFrames && !stop; base += CONCURRENCY) {
          // Backpressure — don't run extraction wildly ahead of tracking.
          while (extracted.length - trackedCount > MAX_LOOKAHEAD) {
            await new Promise((r) => setTimeout(r, 50));
          }
          const indices: number[] = [];
          for (let k = 0; k < CONCURRENCY && base + k < effectiveMaxFrames; k++) {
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
            const r = results[i];
            const originalIdx = indices[i];
            if (r) {
              consecutiveFails = 0;
              extracted.push({ uri: r.uri, frameIndex: originalIdx });
              if (imageWidth === 0 && r.width) {
                imageWidth = r.width;
                imageHeight = r.height ?? 0;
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
        extractionDone = true;
        notifyFrames();
      };

      // Coordinate system + focal scaling depend on imageWidth/imageHeight,
      // which are set on the first successful extraction. Resolve them
      // lazily after at least one frame is in.
      let cx = 0;
      let cy = 0;
      let focalPx = DEFAULT_FOCAL_LENGTH_PX;
      let focalSourceLabel = "Default focal length";

      const allTracking: TrackingData[] = balls.map((b) => ({
        ballId: b.id,
        frames: [],
      }));
      const ballProfiles = balls.map((b) => ({
        id: b.id,
        profile: b.colorProfile,
      }));

      const runTracker = async () => {
        // Reset motion prediction before the first frame.
        await resetTracking(webviewRef);

        let f = 0;
        while (true) {
          while (f >= extracted.length && !extractionDone) {
            await waitForFrameUpdate();
          }
          if (f >= extracted.length) break;

          const { uri, frameIndex: actualFrameIndex } = extracted[f];
          try {
            const results = await detectBalls(
              webviewRef,
              uri,
              ballProfiles,
              f
            );
            for (const r of results) {
              if (r.detection) {
                const track = allTracking.find((t) => t.ballId === r.ballId);
                if (track) {
                  track.frames.push({
                    frameIndex: actualFrameIndex,
                    x: r.detection.x,
                    y: r.detection.y,
                    pixelDiameter: r.detection.pixelDiameter,
                    confidence: r.detection.confidence,
                  });
                }
              }
            }
          } catch (e) {
            console.log(
              "Frame " + f + " error:",
              e instanceof Error ? e.message : e
            );
          }

          f++;
          trackedCount = f;

          // Throttle UI updates — re-rendering on every frame dominates
          // when detection is fast.
          if (f % 5 === 0) {
            const denom = extractionDone
              ? Math.max(extracted.length, 1)
              : Math.max(extracted.length, MAX_FRAMES * 0.2);
            setProgress(20 + Math.min(60, (f / denom) * 60));
            setStatus(
              "Tracking " +
                f +
                "/" +
                (extractionDone ? extracted.length : "…") +
                " (" +
                balls.length +
                " balls)"
            );
          }
        }
      };

      await Promise.all([runExtractor(), runTracker()]);

      if (extracted.length < 4) {
        setPhase("error");
        setStatus(
          "Only " + extracted.length + " frames extracted. Need a longer video."
        );
        return;
      }

      setFrames(extracted.map((e) => e.uri));

      // Coordinate system source of truth: detector outputs (x, y) in
      // thumbnail-pixel space, so cx/cy/f must live in that same space.
      // Focal length is now resolved from EXIF → device table → default,
      // surfacing which path won via the status string so the user
      // knows whether the distance numbers are trustworthy.
      cx = imageWidth > 0 ? imageWidth / 2 : 0;
      cy = imageHeight > 0 ? imageHeight / 2 : 0;
      if (imageWidth > 0 && extracted.length > 0) {
        const fl = await getFocalLengthPx(
          extracted[0].uri,
          imageWidth,
          lensZoom
        );
        focalPx = fl.focalPx;
        focalSourceLabel =
          fl.source === "device"
            ? "Calibrated from device profile"
            : "Using default calibration — may be inaccurate";
        setStatus(focalSourceLabel);
      } else {
        focalPx = DEFAULT_FOCAL_LENGTH_PX;
        focalSourceLabel = "Using default calibration — may be inaccurate";
      }

      setTrackingResults(allTracking);

      const totalDetections = allTracking.reduce(
        (sum, t) => sum + t.frames.length, 0
      );

      if (totalDetections === 0) {
        setPhase("error");
        setStatus(
          "Could not find any balls. Make sure the ball color " +
          "stands out from the water and is visible in the video."
        );
        return;
      }

      // Show detection stats
      let statsMsg = "";
      for (const track of allTracking) {
        const ball = balls.find((b) => b.id === track.ballId);
        if (ball) {
          statsMsg += ball.colorName + ": " + track.frames.length + "/" + extracted.length + "  ";
        }
      }
      setStatus(statsMsg);

      // PHASE 3: Per-segment analysis. The video is sliced into configured
      // segment windows by frameIndex; each window fits amplitudes at the
      // globally selected component periods. Segment 1 acts as the reference
      // amplitude for each component downstream.
      setPhase("computing");
      setStatus("Analyzing segments...");
      setProgress(85);

      // Pick the primary ball — the one with the most detections.
      const primary = allTracking.reduce(
        (best, t) => (t.frames.length > best.frames.length ? t : best),
        allTracking[0]
      );
      const primaryBall = balls.find((b) => b.id === primary.ballId);
      if (!primaryBall) {
        setPhase("error");
        setStatus("No registered ball matched the tracked frames.");
        return;
      }

      // Drop trailing static detections — expo-video-thumbnails clamps
      // past video end, so the detector sees identical phantom frames.
      {
        let trimEnd = primary.frames.length;
        while (trimEnd >= 2) {
          const a = primary.frames[trimEnd - 1];
          const b = primary.frames[trimEnd - 2];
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
        primary.frames = primary.frames.slice(0, trimEnd);
      }
      if (primary.frames.length === 0) {
        setPhase("error");
        setStatus(
          primaryBall.colorName +
            " ball was never seen moving. Make sure the ball is in the water."
        );
        return;
      }

      // Drop low-confidence detections before any analysis. Refine fallback
      // frames are deliberately below this cutoff so approximate low-res
      // diameters do not bias distance.
      const MIN_CONFIDENCE = 0.2;
      const framesAfterTrim = primary.frames.length;
      primary.frames = primary.frames.filter(
        (f) => f.confidence >= MIN_CONFIDENCE
      );
      const lowConfidenceRejected = framesAfterTrim - primary.frames.length;
      if (primary.frames.length === 0) {
        setPhase("error");
        setStatus(
          primaryBall.colorName +
            " ball detections were too low-confidence. Try better lighting or a clearer ball color."
        );
        return;
      }

      const median = (xs: number[]): number => {
        const s = [...xs].sort((a, b) => a - b);
        return s.length % 2 === 1
          ? s[(s.length - 1) / 2]
          : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
      };
      const distAt = (pixD: number) =>
        computeDistance(focalPx, primaryBall.diameter, pixD);

      // Roll-correct each detection's (x, y) per-frame using that
      // frame's instantaneous orientation. Roll-rotation about the image
      // center mixes x into y, so it must be per-frame even though the
      // averaged roll/pitch we use elsewhere are per-window.
      const yCorrected: number[] = primary.frames.map((f) => {
        const o = orientationAt(f.frameIndex * FRAME_INTERVAL_MS);
        const dx = f.x - cx;
        const dy = f.y - cy;
        return -dx * Math.sin(o.roll) + dy * Math.cos(o.roll) + cy;
      });

      // 5-frame centered median on yCorrected — kills single-frame
      // tracker glitches before they leak into the sine fit. At 10 FPS
      // a 5-frame window is ~500 ms, narrow vs. typical 3+ s wave periods.
      const yMedian = (xs: number[]): number => {
        const s = [...xs].sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)];
      };
      const ySmoothed: number[] = yCorrected.map((_, idx) => {
        const lo = Math.max(0, idx - 2);
        const hi = Math.min(yCorrected.length, idx + 3);
        return yMedian(yCorrected.slice(lo, hi));
      });

      // 9-frame median pixel-diameter smoothing — same idea, suppresses
      // specular-highlight / morphology glitches before distance solve.
      const smoothedPixD: number[] = primary.frames.map((_, idx) => {
        const lo = Math.max(0, idx - SMOOTHING_RADIUS);
        const hi = Math.min(primary.frames.length, idx + SMOOTHING_RADIUS + 1);
        return median(
          primary.frames.slice(lo, hi).map((f) => f.pixelDiameter)
        );
      });

      const referenceDiameterCandidates = primary.frames
        .map((frame, idx) => ({ frame, diameter: smoothedPixD[idx] }))
        .filter(({ frame }) => frame.frameIndex < SEGMENT_FRAMES)
        .map(({ diameter }) => diameter);
      const referenceDiameterPx = median(
        referenceDiameterCandidates.length >= 6
          ? referenceDiameterCandidates
          : smoothedPixD
      );

      const spectrumSamples = primary.frames.map((frame, idx) => ({
        frameIndex: frame.frameIndex,
        y: ySmoothed[idx],
      }));
      let spectralComponents: ReturnType<typeof estimateDominantPeriods>;
      try {
        spectralComponents = estimateDominantPeriods(spectrumSamples, FPS, {
          minPeriodSec: 3,
          maxPeriodSec: 20,
          coarseStepSec: 0.1,
          maxComponents: 3,
        });
      } catch {
        setPhase("error");
        setStatus(
          "Could not identify stable wave periods. Try a longer, steadier recording."
        );
        return;
      }
      if (spectralComponents.length === 0) {
        setPhase("error");
        setStatus(
          "No usable wave periods found. Try recording clearer wave motion."
        );
        return;
      }
      const componentFrequencies = spectralComponents.map((c) => c.frequency);

      type SegmentComponent = {
        period: number;
        amplitudeM: number;
        weight: number;
        confidence: number;
      };
      type Segment = {
        period: number;
        periodConf: number;
        amplitudeM: number;
        distanceM: number;
        frameIndex: number;
        medPixD: number;
        acceptedFrames: number;
        pitchDeg: number;
        rollDeg: number;
        components: SegmentComponent[];
      };
      const segments: Segment[] = [];

      // Largest observed frameIndex bounds how many segments we walk;
      // anything past that is video that didn't track at all.
      const lastFrameIndex =
        primary.frames.length > 0
          ? primary.frames[primary.frames.length - 1].frameIndex
          : -1;
      const numSegments = Math.floor((lastFrameIndex + 1) / SEGMENT_FRAMES);

      for (let s = 0; s < numSegments; s++) {
        const lo = s * SEGMENT_FRAMES;
        const hi = (s + 1) * SEGMENT_FRAMES;
        const idxs: number[] = [];
        for (let i = 0; i < primary.frames.length; i++) {
          const fi = primary.frames[i].frameIndex;
          if (fi >= lo && fi < hi) idxs.push(i);
        }
        if (idxs.length < SEGMENT_FRAMES * 0.3) continue;

        // MAD-based outlier reject on pixel diameter: kill splash /
        // partial-occlusion frames before they bias either distance
        // (medPixD) or amplitude (fit residuals). 1.4826 × 2.5 ≈ 3.7σ
        // equivalent for normal-distributed noise; floor MAD at 0.5 px
        // to avoid over-pruning when the segment is genuinely tight.
        const segPixD = idxs.map((i) => smoothedPixD[i]);
        const medSeg = median(segPixD);
        const mad = median(segPixD.map((v) => Math.abs(v - medSeg)));
        const cut = Math.max(0.5, 1.4826 * 2.5 * mad);
        const filteredIdxs = idxs.filter(
          (i) => Math.abs(smoothedPixD[i] - medSeg) <= cut
        );
        if (filteredIdxs.length < SEGMENT_FRAMES * 0.3) continue;

        const segmentSamples = filteredIdxs.map((i) => ({
          frameIndex: primary.frames[i].frameIndex,
          y: ySmoothed[i],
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

        const medPixD = median(filteredIdxs.map((i) => smoothedPixD[i]));
        const medY = median(filteredIdxs.map((i) => ySmoothed[i]));
        const angles = avgOrientationOverFrames(
          filteredIdxs.map((i) => primary.frames[i].frameIndex)
        );

        const pitchScale = Math.max(0.0001, Math.cos(angles.pitchDown));
        const components = fit.components.map((component, idx) => {
          const ampPixWorld = component.amplitude / pitchScale;
          return {
            period: spectralComponents[idx].period,
            amplitudeM: pixelToReal(
              ampPixWorld,
              medPixD,
              primaryBall.diameter
            ),
            weight: spectralComponents[idx].powerShare,
            confidence: fit.confidence,
          };
        });
        const amplitudeM = components[0]?.amplitudeM ?? 0;

        const rayPitch = angles.pitchDown + Math.atan((medY - cy) / focalPx);
        const distanceM = distAt(medPixD) * Math.cos(rayPitch);

        segments.push({
          period: spectralComponents[0].period,
          periodConf: fit.confidence * spectralComponents[0].powerShare,
          amplitudeM,
          distanceM,
          frameIndex: primary.frames[filteredIdxs[0]].frameIndex,
          medPixD,
          acceptedFrames: filteredIdxs.length,
          pitchDeg: (angles.pitchDown * 180) / Math.PI,
          rollDeg: (angles.roll * 180) / Math.PI,
          components,
        });
      }

      if (segments.length === 0) {
        setPhase("error");
        setStatus(
          primaryBall.colorName +
            " ball not seen often enough in any " +
            SEGMENT_SEC +
            " s window. Try a longer or clearer recording."
        );
        return;
      }

      setProgress(95);

      // Segment 1 is the offshore/reference window: T and As come from it,
      // and shoaling distances are reported relative to its anchor.
      const period = segments[0].period;
      const periodConfidence = segments[0].periodConf;
      const refAmp = segments[0].amplitudeM;
      const anchorDist = segments[0].distanceM;
      const referenceSegment = segments[0];

      const referenceComponents = segments[0].components;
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

      const componentSummary = spectralComponents
        .map(
          (component) =>
            component.period.toFixed(1) +
            "s " +
            (component.powerShare * 100).toFixed(0) +
            "%"
        )
        .join(", ");
      const debug = {
        camera: cameraLabel,
        selectedLens: selectedLensName ?? "default",
        zoomFactor: lensZoom,
        previewZoom: isFinite(previewZoom) ? previewZoom : 0,
        focalPx: Math.round(focalPx),
        focalSource: focalSourceLabel,
        referenceDiameterPx: Math.round(referenceDiameterPx * 10) / 10,
        referencePitchDeg:
          Math.round(referenceSegment.pitchDeg * 10) / 10,
        referenceRollDeg: Math.round(referenceSegment.rollDeg * 10) / 10,
        acceptedFrames: segments.reduce(
          (sum, segment) => sum + segment.acceptedFrames,
          0
        ),
        lowConfidenceRejected,
        sensorSamples: motionRaw.length,
      };
      let summary =
        SEGMENT_SEC + " s segments: " + segments.length + "\n" +
        "Wave components: " +
        componentSummary +
        "\n" +
        "Reference (seg 1): T=" +
        period.toFixed(2) +
        "s · A=" +
        (refAmp * 100).toFixed(1) +
        "cm (conf " +
        (periodConfidence * 100).toFixed(0) +
        "%)" +
        "\nDiagnostics: " +
        debug.camera +
        " · focal " +
        debug.focalPx +
        " px · ball " +
        debug.referenceDiameterPx +
        " px · tilt pitch " +
        debug.referencePitchDeg +
        "°, roll " +
        debug.referenceRollDeg +
        "°";
      for (let si = 1; si < segments.length; si++) {
        summary +=
          "\nSeg " +
          (si + 1) +
          ": T=" +
          segments[si].period.toFixed(2) +
          "s · A=" +
          (segments[si].amplitudeM * 100).toFixed(1) +
          "cm · Δd=" +
          points[si].distance +
          "m";
      }
      setResultSummary(summary);

      setProgress(100);
      setPhase("done");
      setStatus(
        "Done — " +
          segments.length +
          " segment" +
          (segments.length === 1 ? "" : "s")
      );

      setTimeout(() => {
        (router as any).push({
          pathname: "/results",
          params: {
            T: period.toFixed(3),
            Tconf: periodConfidence.toFixed(3),
            As: refAmp.toFixed(4),
            points: JSON.stringify(points),
            debug: JSON.stringify(debug),
          },
        });
      }, 2000);
    } catch (e) {
      setPhase("error");
      setStatus("Error: " + (e instanceof Error ? e.message : "Unknown"));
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
            ? "Starting engine"
            : phase === "extracting"
            ? "Extracting frames"
            : phase === "tracking"
            ? "Tracking balls"
            : phase === "computing"
            ? "Computing depths"
            : phase === "done"
            ? "Complete!"
            : "Error"}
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

        {trackingResults.length > 0 && (
          <View style={styles.statsWrap}>
            {trackingResults.map((track) => {
              const ball = balls.find((b) => b.id === track.ballId);
              if (!ball) return null;
              return (
                <View key={track.ballId} style={styles.statRow}>
                  <View style={[styles.statDot, { backgroundColor: ball.colorHex }]} />
                  <Text style={styles.statName}>{ball.colorName}</Text>
                  <Text style={styles.statCount}>
                    {track.frames.length}/{frames.length}
                  </Text>
                  <Text style={[styles.statConf, track.frames.length < 4 && styles.statWarn]}>
                    {track.frames.length >= 4 ? "✓" : "low"}
                  </Text>
                </View>
              );
            })}
          </View>
        )}

        {phase === "done" && resultSummary.length > 0 && (
          <View style={styles.summaryBox}>
            <Text style={styles.summaryTxt}>{resultSummary}</Text>
          </View>
        )}

        {phase === "error" && (
          <Pressable onPress={() => router.back()} style={styles.retryBtn}>
            <Text style={styles.retryTxt}>← Go back and retry</Text>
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
