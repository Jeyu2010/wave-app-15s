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
// fast-tflite is a native module that only links in a development /
// production build. Importing it eagerly would crash Expo Go at app
// boot, so we require() it lazily inside the model-loading effect and
// surface a friendly error when it isn't available.
import { ColorProfile, Detection } from "../lib/ballDetector";
import {
  VISION_ENGINE_HTML,
  handleVisionMessage,
  loadAndExtractTensor,
  refineInBbox,
} from "../lib/visionEngine";
import {
  estimateDominantPeriods,
  fitMultiSineAtFrequencies,
  pixelToReal,
} from "../lib/signalAnalysis";
import {
  computeDistance,
  DEFAULT_FOCAL_LENGTH_PX,
} from "../lib/distanceCalc";

type MotionSample = {
  t: number;
  ax: number;
  ay: number;
  az: number;
  beta?: number;
  gamma?: number;
};

type Orientation = { roll: number; pitchDown: number };
const ZERO_ORIENTATION: Orientation = { roll: 0, pitchDown: 0 };

const FRAME_INTERVAL_MS = 200;
const MAX_FRAMES = 1500;
const FPS = 1000 / FRAME_INTERVAL_MS;
const SEGMENT_SEC = 15;
const SEGMENT_FRAMES = SEGMENT_SEC * FPS;
const SMOOTHING_RADIUS = 2;

const YOLO_INPUT = 640;
const YOLO_CONF_THRESHOLD = 0.25;
const YOLO_NMS_IOU = 0.5;
const COCO_SPORTS_BALL = 32;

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

type Bbox = { x: number; y: number; w: number; h: number; score: number };

export default function ProcessingYoloScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const webviewRef = useRef<WebView>(null);

  const videoUri = params.videoUri as string;
  const balls: BallInfo[] = JSON.parse(params.registeredBalls as string);

  const [status, setStatus] = useState("Loading detector...");
  const [progress, setProgress] = useState(0);
  const [phase, setPhase] = useState<string>("init");

  const [frames, setFrames] = useState<string[]>([]);
  const [trackingResults, setTrackingResults] = useState<TrackingData[]>([]);
  const [resultSummary, setResultSummary] = useState("");
  const [engineReady, setEngineReady] = useState(false);
  const [modelReady, setModelReady] = useState(false);
  // Loose type — the real type comes from react-native-fast-tflite,
  // which we only require() lazily.
  const modelRef = useRef<any>(null);

  function onWebViewMsg(event: any) {
    handleVisionMessage(event);
    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg.type === "ready") setEngineReady(true);
    } catch {}
  }

  // Load the YOLO model once on mount. The require() is wrapped because
  // react-native-fast-tflite isn't present in Expo Go — there we want a
  // clean "use a dev build" message instead of a crash.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let fastTflite: any;
      try {
        fastTflite = require("react-native-fast-tflite");
      } catch {
        if (cancelled) return;
        setPhase("error");
        setStatus(
          "YOLO detection isn't available in Expo Go. " +
            "Build a development build (npx expo run:ios or eas build " +
            "--profile development) and open the app from there."
        );
        return;
      }
      const modelAsset = require("../assets/yolov8n_float32.tflite");
      let m;
      try {
        m = await fastTflite.loadTensorflowModel(modelAsset, ["core-ml"]);
      } catch {
        try {
          m = await fastTflite.loadTensorflowModel(modelAsset, []);
        } catch (e) {
          if (cancelled) return;
          setPhase("error");
          setStatus(
            "Failed to load YOLO model: " +
              (e instanceof Error ? e.message : "unknown error")
          );
          return;
        }
      }
      if (cancelled) return;
      modelRef.current = m;
      setModelReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (engineReady && modelReady) {
      runPipeline();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engineReady, modelReady]);

  async function runPipeline() {
    try {
      // Motion buffer & orientation helpers — verbatim from processing.tsx.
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

      const motionAngles: { t: number; roll: number; pitchDown: number }[] = [];
      if (motionRaw.length > 0) {
        let gx = motionRaw[0].ax;
        let gy = motionRaw[0].ay;
        let gz = motionRaw[0].az;
        for (let k = 0; k < motionRaw.length; k++) {
          const s = motionRaw[k];
          const dt = k === 0 ? 20 : Math.max(1, s.t - motionRaw[k - 1].t);
          const alpha = dt / (500 + dt);
          gx += alpha * (s.ax - gx);
          gy += alpha * (s.ay - gy);
          gz += alpha * (s.az - gz);

          let roll: number;
          let pitchDown: number;
          if (
            s.beta !== undefined &&
            s.gamma !== undefined &&
            isFinite(s.beta) &&
            isFinite(s.gamma)
          ) {
            roll = s.gamma;
            pitchDown = -s.beta + Math.PI / 2;
          } else {
            roll = Math.atan2(gx, -gy);
            pitchDown = Math.atan2(-gz, -gy);
          }
          motionAngles.push({ t: s.t, roll, pitchDown });
        }
      }

      function orientationAt(tMs: number): Orientation {
        if (motionAngles.length === 0) return ZERO_ORIENTATION;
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

      // Single-ball pipeline — `balls[0]` is the only ball.
      if (balls.length === 0) {
        setPhase("error");
        setStatus("No ball registered.");
        return;
      }
      const primaryBall = balls[0];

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
        const MAX_LOOKAHEAD = 30;
        let consecutiveFails = 0;
        let stop = false;
        for (let base = 0; base < effectiveMaxFrames && !stop; base += CONCURRENCY) {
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

      const allTracking: TrackingData[] = [
        { ballId: primaryBall.id, frames: [] },
      ];

      // YOLO output post-processing — Ultralytics TFLite export shape
      // [1, 84, 8400] flattened. anchor stride = 8400; channel stride = 1
      // when accessed as out[c * 8400 + a]. Filters to "sports ball"
      // class (COCO 32) and applies NMS.
      const decodeYoloOutput = (
        out: Float32Array,
        scale: number,
        padX: number,
        padY: number,
        origW: number,
        origH: number
      ): Bbox[] => {
        const numAnchors = 8400;
        const numClasses = 80;
        const candidates: Bbox[] = [];

        const topByClass: { score: number; anchor: number }[] = new Array(numClasses)
          .fill(null)
          .map(() => ({ score: 0, anchor: -1 }));

        for (let a = 0; a < numAnchors; a++) {
          // Find the max class score for this anchor.
          let bestCls = -1;
          let bestScore = 0;
          for (let c = 0; c < numClasses; c++) {
            const v = out[(4 + c) * numAnchors + a];
            if (v > bestScore) {
              bestScore = v;
              bestCls = c;
            }
            if (v > topByClass[c].score) {
              topByClass[c] = { score: v, anchor: a };
            }
          }
          if (bestCls !== COCO_SPORTS_BALL) continue;
          if (bestScore < YOLO_CONF_THRESHOLD) continue;

          // Box center & size in 640-letterbox coords.
          const cx = out[0 * numAnchors + a];
          const cy = out[1 * numAnchors + a];
          const w = out[2 * numAnchors + a];
          const h = out[3 * numAnchors + a];

          // Un-letterbox to original-image coords.
          const ox = (cx - padX) / scale;
          const oy = (cy - padY) / scale;
          const ow = w / scale;
          const oh = h / scale;

          const x = Math.max(0, ox - ow / 2);
          const y = Math.max(0, oy - oh / 2);
          const wClamp = Math.min(origW - x, ow);
          const hClamp = Math.min(origH - y, oh);
          if (wClamp <= 1 || hClamp <= 1) continue;

          candidates.push({
            x,
            y,
            w: wClamp,
            h: hClamp,
            score: bestScore,
          });
        }

        const top5 = topByClass
          .map((t, c) => ({ c, score: t.score }))
          .sort((a, b) => b.score - a.score)
          .slice(0, 5);
        console.log(
          "[YOLO debug] top5 classes:",
          top5.map((t) => `cls=${t.c} score=${t.score.toFixed(3)}`).join(", "),
          "| sports-ball score:",
          topByClass[COCO_SPORTS_BALL].score.toFixed(3),
          "| candidates:",
          candidates.length
        );

        // Greedy NMS.
        candidates.sort((a, b) => b.score - a.score);
        const kept: Bbox[] = [];
        const suppressed = new Uint8Array(candidates.length);
        for (let i = 0; i < candidates.length; i++) {
          if (suppressed[i]) continue;
          const a = candidates[i];
          kept.push(a);
          for (let j = i + 1; j < candidates.length; j++) {
            if (suppressed[j]) continue;
            const b = candidates[j];
            const ix1 = Math.max(a.x, b.x);
            const iy1 = Math.max(a.y, b.y);
            const ix2 = Math.min(a.x + a.w, b.x + b.w);
            const iy2 = Math.min(a.y + a.h, b.y + b.h);
            const iw = Math.max(0, ix2 - ix1);
            const ih = Math.max(0, iy2 - iy1);
            const inter = iw * ih;
            const union = a.w * a.h + b.w * b.h - inter;
            if (union > 0 && inter / union > YOLO_NMS_IOU) {
              suppressed[j] = 1;
            }
          }
        }
        return kept;
      };

      const inputBuffer = new Float32Array(YOLO_INPUT * YOLO_INPUT * 3);

      const runTracker = async () => {
        const model = modelRef.current!;
        let f = 0;
        while (true) {
          while (f >= extracted.length && !extractionDone) {
            await waitForFrameUpdate();
          }
          if (f >= extracted.length) break;

          const { uri, frameIndex: actualFrameIndex } = extracted[f];
          try {
            // 1. Decode + letterbox in WebView, get the RGB tensor back.
            const tensor = await loadAndExtractTensor(
              webviewRef,
              uri,
              f,
              YOLO_INPUT
            );

            // 2. Normalize uint8 to float32 / 255.
            for (let i = 0; i < tensor.rgb.length; i++) {
              inputBuffer[i] = tensor.rgb[i] / 255;
            }

            // 3. Run the model. fast-tflite takes/returns ArrayBuffers.
            const outputs = await model.run([inputBuffer.buffer as ArrayBuffer]);
            const out = new Float32Array(outputs[0]);

            // 4. Decode + filter to sports-ball class + NMS.
            const boxes = decodeYoloOutput(
              out,
              tensor.scale,
              tensor.padX,
              tensor.padY,
              tensor.origW,
              tensor.origH
            );

            // 5. Pick the highest-confidence box, then refine inside it
            //    using the registered ball's color profile to recover the
            //    actual pixel diameter (rather than the bbox edge).
            if (boxes.length > 0) {
              const best = boxes[0];
              const refined: Detection | null = await refineInBbox(
                webviewRef,
                f,
                { x: best.x, y: best.y, w: best.w, h: best.h },
                primaryBall.colorProfile
              );
              if (refined) {
                allTracking[0].frames.push({
                  frameIndex: actualFrameIndex,
                  x: refined.x,
                  y: refined.y,
                  pixelDiameter: refined.pixelDiameter,
                  confidence: refined.confidence,
                });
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

          if (f % 5 === 0) {
            const denom = extractionDone
              ? Math.max(extracted.length, 1)
              : Math.max(extracted.length, MAX_FRAMES * 0.2);
            setProgress(20 + Math.min(60, (f / denom) * 60));
            setStatus(
              "Tracking " +
                f +
                "/" +
                (extractionDone ? extracted.length : "…")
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

      const cx = imageWidth > 0 ? imageWidth / 2 : 0;
      const cy = imageHeight > 0 ? imageHeight / 2 : 0;
      const focalPx =
        imageWidth > 0
          ? DEFAULT_FOCAL_LENGTH_PX * (imageWidth / 1920)
          : DEFAULT_FOCAL_LENGTH_PX;

      setTrackingResults(allTracking);

      const primary = allTracking[0];
      const totalDetections = primary.frames.length;

      if (totalDetections === 0) {
        setPhase("error");
        setStatus(
          "YOLO did not find the ball in any frame. Try a clearer recording or " +
            "a more contrasting background."
        );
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

      // PHASE 3: Per-segment analysis. Identical to the color path:
      // segment windows fit amplitudes at the globally selected component
      // periods, and segment 1 supplies the component reference amplitudes.
      setPhase("computing");
      setStatus("Analyzing segments...");
      setProgress(85);

      const median = (xs: number[]): number => {
        const s = [...xs].sort((a, b) => a - b);
        return s.length % 2 === 1
          ? s[(s.length - 1) / 2]
          : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
      };
      const distAt = (pixD: number) =>
        computeDistance(focalPx, primaryBall.diameter, pixD);

      const yCorrected: number[] = primary.frames.map((f) => {
        const o = orientationAt(f.frameIndex * FRAME_INTERVAL_MS);
        const dx = f.x - cx;
        const dy = f.y - cy;
        return -dx * Math.sin(o.roll) + dy * Math.cos(o.roll) + cy;
      });

      const ySmoothed: number[] = yCorrected.map((_, idx) => {
        const a = yCorrected[Math.max(0, idx - 1)];
        const b = yCorrected[idx];
        const c = yCorrected[Math.min(yCorrected.length - 1, idx + 1)];
        return a < b
          ? b < c
            ? b
            : a < c
            ? c
            : a
          : a < c
          ? a
          : b < c
          ? c
          : b;
      });

      const smoothedPixD: number[] = primary.frames.map((_, idx) => {
        const lo = Math.max(0, idx - SMOOTHING_RADIUS);
        const hi = Math.min(primary.frames.length, idx + SMOOTHING_RADIUS + 1);
        return median(primary.frames.slice(lo, hi).map((f) => f.pixelDiameter));
      });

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
        components: SegmentComponent[];
      };
      const segments: Segment[] = [];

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
        if (idxs.length < SEGMENT_FRAMES * 0.6) continue;

        const segmentSamples = idxs.map((i) => ({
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

        const medPixD = median(idxs.map((i) => smoothedPixD[i]));
        const medY = median(idxs.map((i) => ySmoothed[i]));
        const angles = avgOrientationOverFrames(
          idxs.map((i) => primary.frames[i].frameIndex)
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
          frameIndex: primary.frames[idxs[0]].frameIndex,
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

      const period = segments[0].period;
      const periodConfidence = segments[0].periodConf;
      const refAmp = segments[0].amplitudeM;
      const anchorDist = segments[0].distanceM;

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
        "%)";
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
            ? "Loading detector"
            : phase === "tracking"
            ? "Tracking ball (YOLO)"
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
                  <View
                    style={[styles.statDot, { backgroundColor: ball.colorHex }]}
                  />
                  <Text style={styles.statName}>{ball.colorName}</Text>
                  <Text style={styles.statCount}>
                    {track.frames.length}/{frames.length}
                  </Text>
                  <Text
                    style={[
                      styles.statConf,
                      track.frames.length < 4 && styles.statWarn,
                    ]}
                  >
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
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 32,
  },
  iconWrap: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: "#111e2e",
    borderWidth: 1,
    borderColor: "#1e2d42",
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 24,
  },
  iconSpin: { fontSize: 32, color: "#4fc3f7" },
  iconDone: { fontSize: 32, color: "#1D9E75" },
  iconError: { fontSize: 32, color: "#e24b4a" },
  title: {
    fontSize: 22,
    fontWeight: "700",
    color: "#e8f0fe",
    marginBottom: 8,
    textAlign: "center",
  },
  status: {
    fontSize: 14,
    color: "#7a8ba3",
    textAlign: "center",
    marginBottom: 24,
    lineHeight: 20,
    paddingHorizontal: 16,
  },
  progressTrack: {
    width: "100%",
    height: 6,
    backgroundColor: "#1e2d42",
    borderRadius: 3,
    overflow: "hidden",
    marginBottom: 8,
  },
  progressFill: { height: "100%", backgroundColor: "#4fc3f7", borderRadius: 3 },
  progressDone: { backgroundColor: "#1D9E75" },
  percent: { fontSize: 13, color: "#5a7a9a", marginBottom: 24 },
  statsWrap: {
    width: "100%",
    backgroundColor: "#0e1825",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 10,
    padding: 12,
    marginTop: 8,
  },
  statRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 6,
  },
  statDot: { width: 10, height: 10, borderRadius: 5 },
  statName: { color: "#c8d6e5", fontSize: 13, fontWeight: "500", flex: 1 },
  statCount: { color: "#5a7a9a", fontSize: 12 },
  statConf: {
    color: "#1D9E75",
    fontSize: 12,
    fontWeight: "600",
    width: 28,
    textAlign: "right",
  },
  statWarn: { color: "#ef9f27" },
  summaryBox: {
    width: "100%",
    backgroundColor: "#111e2e",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 10,
    padding: 14,
    marginTop: 16,
  },
  summaryTxt: { color: "#7a8ba3", fontSize: 12, lineHeight: 18 },
  retryBtn: {
    marginTop: 20,
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 24,
  },
  retryTxt: { color: "#4fc3f7", fontSize: 14, fontWeight: "500" },
});
