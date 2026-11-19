/**
 * Per-section analysis of a finished track: everything between "the tracker
 * returned centres" and "here is each section's period and amplitude".
 *
 * Lives here rather than in the processing screen so it can be exercised
 * end-to-end with synthetic recordings (see syntheticMeasurement.test.ts).
 */
import { reconstructBallWorldPosition } from "./ballGeometry";
import type { CameraIntrinsics, CameraOrientation } from "./captureCalibration";
import {
  combinePeriodEstimates,
  MIN_COMPLETE_WAVE_CYCLES,
  type PeriodEstimate,
  type WaterCellPeriodFit,
} from "./periodConsensus";
import { dropRapidOutliers } from "./sampleOutliers";
import {
  assessTemporalCoverage,
  estimateDominantPeriods,
  fitSineAtFrequency,
  medianNumber,
  medianSmoothSamplesByTime,
  type Sample,
  type SineFit,
  type SpectralComponent,
  type TemporalCoverage,
} from "./signalAnalysis";
import { filterCleanStationaryFrames } from "./trackingQuality";
import {
  metresPerPixel,
  opticalDepthM,
  pixelAmplitudeToMetres,
  verticalImageSignal,
} from "./verticalAmplitude";
import {
  ANALYSIS_FRAME_RATE,
  ANALYSIS_SECTION_SEC,
  DIAMETER_MEDIAN_WINDOW_SEC,
  measurementTimeBounds,
} from "../constants/measurement";

// What the period sweep searches. There is no separate "usable wave" band:
// the strongest period found is the one used, short chop or long swell. The
// floor sits below any wave that shoals at these depths; the ceiling is the
// longest period a section can show at least MIN_COMPLETE_WAVE_CYCLES times.
export const MEASURE_MIN_PERIOD_SEC = 1.5;
export const MEASURE_MAX_PERIOD_SEC =
  ANALYSIS_SECTION_SEC / MIN_COMPLETE_WAVE_CYCLES;
export const WAVE_PERIOD_STEP_SEC = 0.1;
export const RELAXED_MIN_TRACKING_COVERAGE = 0.08;
export const MIN_FIT_SAMPLES = 6;
export const RELAXED_SEGMENT_CYCLE_FRACTION = 0.5;

/** One accepted detection from the vision engine, on the video clock. */
export type TrackedFrame = {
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
  visibleFraction?: number;
  /** Water hid part of the ball, so pixelDiameter reads small. */
  partlyHidden?: boolean;
};

/** A tracked frame after projection and cleaning, ready to be fitted. */
export type AnalysisFrame = TrackedFrame & {
  verticalM: number;
  horizontalDistanceM: number;
  /** q(t): image motion projected onto real vertical, in pixels. */
  qPx: number;
  lateralM: number;
  relativeRangeUncertainty: number;
  yWave: number;
  smoothedPixD: number;
};

/** One water grid cell's appearance on one frame, from the vision engine. */
export type WaterStripSample = {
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

/**
 * One fixed scale per section, taken from that section's Circling2 anchor.
 * PXD2 and P2 never change inside a section, so neither do the range and the
 * metres-per-pixel used to convert its amplitude.
 */
export type SectionScale = {
  rollRad: number;
  pitchDownRad: number;
  rangeM: number;
  metresPerPixelAtBall: number;
  /** The ball diameter, in frame pixels, this scale was built from. */
  diameterPx: number;
  /**
   * tan of how far the line of sight to the ball dips below horizontal. Sets
   * how much of the ball's toward/away surge leaks into q(t).
   */
  tanDepression: number;
};

export function waveSamples(frames: readonly AnalysisFrame[]): Sample[] {
  return frames.map((frame) => ({
    frameIndex: frame.frameIndex,
    timeSec: frame.timeSec,
    y: frame.yWave,
  }));
}

/** Seconds of clean signal a section actually holds. */
function cycleWindowSec(coverage: { durationSec: number; coverage: number }) {
  return coverage.durationSec * coverage.coverage;
}

/**
 * Sphere/angular-size geometry on the section's fixed PXD2 (step 12).
 * `x`, `y` and `pixelDiameter` are P2/PXD2 already placed in the analysis
 * frame's pixel grid.
 */
export function buildSectionScale(input: {
  x: number;
  y: number;
  pixelDiameter: number;
  intrinsics: CameraIntrinsics;
  physicalDiameterM: number;
  orientation: CameraOrientation;
}): SectionScale | undefined {
  const { x, y, pixelDiameter, intrinsics, physicalDiameterM, orientation } =
    input;
  if (!(pixelDiameter > 0)) return undefined;
  try {
    const world = reconstructBallWorldPosition({
      xPx: x,
      yPx: y,
      pixelDiameter,
      focalPx: intrinsics.fx,
      focalYPx: intrinsics.fy,
      principalX: intrinsics.cx,
      principalY: intrinsics.cy,
      physicalDiameterM,
      rollRad: orientation.roll,
      pitchDownRad: orientation.pitchDown,
    });
    const focalGeometricPx = Math.sqrt(intrinsics.fx * intrinsics.fy);
    const depthM = opticalDepthM(
      world.rangeM,
      x,
      y,
      intrinsics.cx,
      intrinsics.cy,
      intrinsics.fx,
      intrinsics.fy
    );
    return {
      rollRad: orientation.roll,
      pitchDownRad: orientation.pitchDown,
      rangeM: world.rangeM,
      metresPerPixelAtBall: metresPerPixel(depthM, focalGeometricPx),
      diameterPx: pixelDiameter,
      tanDepression:
        world.horizontalDistanceM > 0
          ? world.verticalDownM / world.horizontalDistanceM
          : 0,
    };
  } catch {
    return undefined;
  }
}

/**
 * Turns one section's raw detections into fit-ready frames: projects each
 * centre onto real vertical, drops throwing/splash frames, and drops samples
 * that jumped away from their neighbours. Nothing is smoothed into the wave
 * signal itself.
 *
 * A frame is never dropped for its detected size. A wave can cover most of
 * the ball, so a small blob is still the ball; its centre is recovered from
 * the known PXD2 radius by the vision engine. The section's fixed PXD2 is
 * likewise what places each frame in the world for the movement checks, so a
 * partly covered ball does not look like one that suddenly leapt away.
 */
export function prepareSectionFrames(
  windowFrames: readonly TrackedFrame[],
  options: {
    /** "The fixed phone roll/pitch": one roll for the whole section. */
    sectionRollRad: number;
    /** PXD2 in this frame's pixels; the per-frame diameter when absent. */
    sectionDiameterPx?: number;
    orientationAt: (timeSec: number) => CameraOrientation;
    intrinsicsAt: (timeSec: number) => CameraIntrinsics;
    physicalDiameterM: number;
    fps?: number;
  }
): { frames: AnalysisFrame[]; rapidOutliers: number } {
  const fps = options.fps ?? ANALYSIS_FRAME_RATE;
  const sectionDiameterPx =
    options.sectionDiameterPx !== undefined && options.sectionDiameterPx > 0
      ? options.sectionDiameterPx
      : undefined;
  const worldFrames = windowFrames.flatMap((frame) => {
    try {
      const orientation = options.orientationAt(frame.timeSec);
      const intrinsics = options.intrinsicsAt(frame.timeSec);
      const world = reconstructBallWorldPosition({
        xPx: frame.x,
        yPx: frame.y,
        pixelDiameter: sectionDiameterPx ?? frame.pixelDiameter,
        focalPx: intrinsics.fx,
        focalYPx: intrinsics.fy,
        principalX: intrinsics.cx,
        principalY: intrinsics.cy,
        physicalDiameterM: options.physicalDiameterM,
        rollRad: orientation.roll,
        pitchDownRad: orientation.pitchDown,
        radiusUncertaintyPx: frame.radiusUncertaintyPx,
      });
      return [
        {
          ...frame,
          // Image motion projected onto real vertical, in pixels. This is
          // q(t); the world position below is kept only so the stationary
          // and splash filters can go on working in metres.
          qPx: verticalImageSignal(frame.x, frame.y, options.sectionRollRad),
          verticalM: world.verticalDownM,
          horizontalDistanceM: world.horizontalDistanceM,
          lateralM: world.lateralM,
          relativeRangeUncertainty: world.relativeRangeUncertainty,
        },
      ];
    } catch {
      return [];
    }
  });

  let cleanFrames = filterCleanStationaryFrames(worldFrames, {
    referenceDiameterPx: sectionDiameterPx,
  }).frames;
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
  if (cleanFrames.length === 0) return { frames: [], rapidOutliers: 0 };

  // The vertical image signal goes to the fit as measured. Only samples that
  // jumped away from their neighbours are dropped; nothing is smoothed, so
  // the fitted amplitude and period are the real ones.
  const waveRejection = dropRapidOutliers(
    cleanFrames.map((frame) => ({
      frameIndex: frame.frameIndex,
      timeSec: frame.timeSec,
      y: frame.qPx,
    })),
    fps
  );
  const smoothedDiameter = medianSmoothSamplesByTime(
    cleanFrames.map((frame) => ({
      frameIndex: frame.frameIndex,
      timeSec: frame.timeSec,
      y: frame.pixelDiameter,
    })),
    fps,
    DIAMETER_MEDIAN_WINDOW_SEC / 2
  );

  // Outlier rejection removes samples, so the wave signal no longer lines up
  // with cleanFrames by position. Join on frame index and drop the frames
  // whose sample was rejected.
  const waveByFrame = new Map<number, number>(
    waveRejection.samples.map((sample) => [sample.frameIndex, sample.y])
  );
  const analyzedFrames = cleanFrames.flatMap((frame, idx) => {
    const y = waveByFrame.get(frame.frameIndex);
    return y === undefined
      ? []
      : [{ ...frame, yWave: y, smoothedPixD: smoothedDiameter[idx].y }];
  });
  return { frames: analyzedFrames, rapidOutliers: waveRejection.rejected };
}

/** The ball's own period spectrum for one section's q(t). */
export function estimateBallPeriodComponents(
  samples: Sample[],
  coverage: { durationSec: number; coverage: number },
  fps: number = ANALYSIS_FRAME_RATE
): SpectralComponent[] {
  try {
    return estimateDominantPeriods(samples, fps, {
      minPeriodSec: MEASURE_MIN_PERIOD_SEC,
      maxPeriodSec: MEASURE_MAX_PERIOD_SEC,
      coarseStepSec: WAVE_PERIOD_STEP_SEC,
      maxComponents: 3,
      cycleWindowSec: cycleWindowSec(coverage),
      minCycleCount: MIN_COMPLETE_WAVE_CYCLES,
    });
  } catch {
    return [];
  }
}

/**
 * Water-cell period fits for one section. Each of the 2x2 ROI cells carries
 * its own brightness series, so every section produces up to four
 * independent water period estimates.
 */
export function waterCellPeriodFits(
  sectionIndex: number,
  sectionFrames: readonly AnalysisFrame[],
  coverage: { durationSec: number; coverage: number },
  waterStripSamples: readonly WaterStripSample[],
  fps: number = ANALYSIS_FRAME_RATE
): WaterCellPeriodFit[] {
  const bounds = measurementTimeBounds(sectionIndex);
  const acceptedFrameIndices = new Set(
    sectionFrames.map((frame) => frame.frameIndex)
  );
  const sectionSamples = waterStripSamples.filter(
    (sample) =>
      sample.timeSec >= bounds.startSec &&
      sample.timeSec < bounds.endSec &&
      acceptedFrameIndices.has(sample.frameIndex)
  );
  // One fit per grid cell: four independent water period estimates.
  return Array.from(new Set(sectionSamples.map((sample) => sample.regionId)))
    .map((regionId): WaterCellPeriodFit | null => {
      const cellSamples = sectionSamples.filter(
        (sample) => sample.regionId === regionId
      );
      if (cellSamples.length < MIN_FIT_SAMPLES) return null;
      try {
        // Every appearance channel this cell can offer becomes its own time
        // series. A wave rolling through changes the cell's brightness, its
        // saturation, its hue and its colour balance, and each of those is an
        // independent look at the same passing wave.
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
            cellSamples.map((sample) => ({
              frameIndex: sample.frameIndex,
              timeSec: sample.timeSec,
              y: read(sample),
            })),
            fps
          ).samples;
          if (filtered.length < MIN_FIT_SAMPLES) continue;
          let channelComponent;
          try {
            // Components come strongest first; the strongest is the answer.
            channelComponent = estimateDominantPeriods(filtered, fps, {
                minPeriodSec: MEASURE_MIN_PERIOD_SEC,
                maxPeriodSec: MEASURE_MAX_PERIOD_SEC,
                coarseStepSec: WAVE_PERIOD_STEP_SEC,
                maxComponents: 3,
                cycleWindowSec: cycleWindowSec(coverage),
                minCycleCount: MIN_COMPLETE_WAVE_CYCLES,
                minConfidence: 0.05,
              })[0];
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

        // One period for the cell, from whichever channels agree. A channel
        // that saw nothing coherent — hue on flat grey water, for instance —
        // simply fails to join the agreeing group.
        const cellConsensus = combinePeriodEstimates(channelEstimates);
        if (!cellConsensus) return null;
        const usableFraction =
          cellSamples.reduce((sum, sample) => sum + sample.usableFraction, 0) /
          cellSamples.length;
        const frameCoverage = Math.min(
          1,
          cellSamples.length / Math.max(1, sectionFrames.length)
        );
        return {
          regionId,
          period: cellConsensus.period,
          frequency: 1 / cellConsensus.period,
          // Averaging several agreeing channels is better evidence than any
          // one of them, so the cell's confidence is their mean.
          confidence: cellConsensus.strength / cellConsensus.accepted.length,
          cycleCount: cycleWindowSec(coverage) / cellConsensus.period,
          samples: cellSamples.length,
          meanUsableFraction: usableFraction * frameCoverage,
          periodUncertaintySec: cellConsensus.spread * cellConsensus.period,
          splitPeriodDifferenceSec: 0,
          agreeingChannels: cellConsensus.accepted.length,
          channels: cellConsensus.accepted.map((item) => item.source),
        };
      } catch {
        return null;
      }
    })
    .filter((fit): fit is WaterCellPeriodFit => fit !== null);
}

/**
 * Step 17: the four grid-cell periods plus the ball period, as weighted
 * estimates. Strength is what each detector actually had to go on — how well
 * the sine fitted, and for water how much clean water the cell could see.
 */
export function sectionPeriodEstimates(
  waterFits: readonly WaterCellPeriodFit[],
  ballComponent?: { period: number; confidence: number; powerShare: number }
): PeriodEstimate[] {
  const estimates: PeriodEstimate[] = waterFits.map((fit) => ({
    source: fit.regionId ?? "water",
    period: fit.period,
    strength: Math.max(0, fit.confidence * fit.meanUsableFraction),
  }));
  if (ballComponent) {
    estimates.push({
      source: "ball",
      period: ballComponent.period,
      strength: Math.max(
        0,
        ballComponent.confidence * ballComponent.powerShare
      ),
    });
  }
  return estimates;
}

/** Seconds of clean, uncovered detections needed before averaging the scale. */
export const MIN_SCALE_AVERAGING_SEC = 2;
/** A correction beyond this is a tracking problem, not the wave's swing. */
const MAX_SCALE_CORRECTION = 0.25;

export type AveragedSectionPlacement = {
  /**
   * Where the ball sat on average over the section, in frame pixels. The
   * line of sight to it sets how much surge leaks into q(t), so it must not
   * come from wherever one wave happened to carry the ball at the anchor.
   */
  x: number;
  y: number;
  /** PXD2 rescaled to the ball's average apparent size over the section. */
  diameterPx: number;
  /** Section-average apparent size over its size at the anchor moment. */
  ratio: number;
  /** Uncovered detections the average was taken from. */
  framesUsed: number;
};

/**
 * PXD2 and P2 are circled on a single frame, and at that moment the wave may
 * have carried the ball up to A/tanh(kh) nearer or farther, and higher or
 * lower, than it sits on average. Taken as is, that one moment would set the
 * scale for the whole section. The position is therefore the mean tracked
 * centre, and the tracked diameter over the whole section is fitted as
 * C + D·t + a·sin + b·cos at the wave period, which follows both the swing
 * and any slow drift, and PXD2 is rescaled by
 *
 *   (fitted average over the section) / (fitted value at the anchor moment)
 *
 * Only that ratio comes from the tracker, so any fixed bias in how it sizes
 * a blob cancels; the absolute size still comes from the user's circle.
 * Frames where water hid part of the ball are left out, since their detected
 * diameter reads small.
 */
export function sectionAveragedPlacement(
  sectionFrames: readonly AnalysisFrame[],
  anchor: { x: number; y: number; pixelDiameter: number },
  anchorTimeSec: number,
  periodSec: number,
  fps: number = ANALYSIS_FRAME_RATE
): AveragedSectionPlacement {
  const anchorDiameterPx = anchor.pixelDiameter;
  // Centres are trustworthy on every kept frame, covered or not.
  const x =
    sectionFrames.length > 0
      ? sectionFrames.reduce((sum, frame) => sum + frame.x, 0) /
        sectionFrames.length
      : anchor.x;
  const y =
    sectionFrames.length > 0
      ? sectionFrames.reduce((sum, frame) => sum + frame.y, 0) /
        sectionFrames.length
      : anchor.y;
  const unchanged = (framesUsed: number): AveragedSectionPlacement => ({
    x,
    y,
    diameterPx: anchorDiameterPx,
    ratio: 1,
    framesUsed,
  });
  const visible = sectionFrames.filter(
    (frame) => !frame.partlyHidden && frame.pixelDiameter > 0
  );
  // Glare merged into the blob reads large; keep it out of the average.
  const center = medianNumber(visible.map((frame) => frame.pixelDiameter));
  const spread = medianNumber(
    visible.map((frame) => Math.abs(frame.pixelDiameter - center))
  );
  const usable = visible.filter(
    (frame) =>
      Math.abs(frame.pixelDiameter - center) <=
      Math.max(0.5, 3 * 1.4826 * spread)
  );
  if (
    !(anchorDiameterPx > 0) ||
    !(periodSec > 0) ||
    usable.length < Math.max(MIN_FIT_SAMPLES, MIN_SCALE_AVERAGING_SEC * fps)
  ) {
    return unchanged(usable.length);
  }

  let fit: SineFit;
  try {
    fit = fitSineAtFrequency(
      usable.map((frame) => ({
        frameIndex: frame.frameIndex,
        timeSec: frame.timeSec,
        y: frame.pixelDiameter,
      })),
      fps,
      1 / periodSec
    );
  } catch {
    return unchanged(usable.length);
  }
  // The fit's clock starts at its first sample.
  const startSec = usable[0].timeSec;
  const meanSec =
    usable.reduce((sum, frame) => sum + frame.timeSec, 0) / usable.length;
  const average = fit.offset + fit.drift * (meanSec - startSec);
  const anchorElapsed = anchorTimeSec - startSec;
  const atAnchor =
    fit.offset +
    fit.drift * anchorElapsed +
    fit.amplitude *
      Math.sin(2 * Math.PI * fit.frequency * anchorElapsed + fit.phase);
  const ratio = average / atAnchor;
  if (
    !Number.isFinite(ratio) ||
    Math.abs(ratio - 1) > MAX_SCALE_CORRECTION
  ) {
    return unchanged(usable.length);
  }
  return {
    x,
    y,
    diameterPx: anchorDiameterPx * ratio,
    ratio,
    framesUsed: usable.length,
  };
}

export type SectionAmplitude = {
  /** The frames the fit actually used. */
  frames: AnalysisFrame[];
  temporal: TemporalCoverage;
  fit: SineFit;
  amplitudePx: number;
  /** Apx converted with the section's fixed scale and tilt, before surge. */
  amplitudeM: number;
  medianDiameterPx: number;
};

/**
 * Fits one section's q(t) at the agreed period and converts the pixel
 * semi-amplitude to metres with the section's fixed scale. Returns undefined
 * when the section holds too little clean signal to fit.
 */
export function measureSectionAmplitude(
  sectionFrames: readonly AnalysisFrame[],
  periodSec: number,
  scale: SectionScale,
  fps: number = ANALYSIS_FRAME_RATE
): SectionAmplitude | undefined {
  if (sectionFrames.length < MIN_FIT_SAMPLES) return undefined;
  const temporal = assessTemporalCoverage(waveSamples([...sectionFrames]), fps);
  if (
    temporal.coverage < RELAXED_MIN_TRACKING_COVERAGE ||
    cycleWindowSec(temporal) < periodSec * RELAXED_SEGMENT_CYCLE_FRACTION
  ) {
    return undefined;
  }

  const frames = [...sectionFrames];

  let fit: SineFit;
  try {
    fit = fitSineAtFrequency(waveSamples(frames), fps, 1 / periodSec);
  } catch {
    return undefined;
  }
  const amplitudePx = Number.isFinite(fit.amplitude) ? fit.amplitude : 0;
  // Apx -> Am, using this section's fixed metres-per-pixel and the
  // camera-geometry correction for the downward tilt.
  const amplitudeM = pixelAmplitudeToMetres(
    amplitudePx,
    scale.metresPerPixelAtBall,
    scale.pitchDownRad
  );
  if (!Number.isFinite(amplitudeM) || amplitudeM <= 0) return undefined;
  return {
    frames,
    temporal,
    fit,
    amplitudePx,
    amplitudeM,
    medianDiameterPx: medianNumber(frames.map((frame) => frame.smoothedPixD)),
  };
}
