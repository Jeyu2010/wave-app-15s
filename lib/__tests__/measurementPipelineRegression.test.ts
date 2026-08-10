import {
  ANALYSIS_FRAME_RATE,
  MEASUREMENT_SEGMENT_SEC,
} from "../../constants/measurement";
import { computeDistance } from "../distanceCalc";
import {
  bandPassSamples,
  estimateDominantPeriods,
  Sample,
} from "../signalAnalysis";
import { applyZoomToFocalLength } from "../zoomCalibration";
import {
  resolveCalculationPeriod,
  selectJointCalculationPeriod,
} from "../waterStripAnalysis";

const FPS = ANALYSIS_FRAME_RATE;
const DURATION_SEC = MEASUREMENT_SEGMENT_SEC;

function makeNoise(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296 - 0.5;
  };
}

function detectorTelemetry(
  periodSec: number,
  amplitude: number,
  seed: number,
  keepFrame: (frameIndex: number) => boolean = () => true
): Sample[] {
  const noise = makeNoise(seed);
  return Array.from({ length: DURATION_SEC * FPS }, (_, frameIndex) => {
    const timeSec = frameIndex / FPS;
    return {
      frameIndex,
      y:
        100 +
        amplitude * Math.sin((2 * Math.PI * timeSec) / periodSec + 0.3) +
        3 * Math.sin((2 * Math.PI * timeSec) / 0.8) +
        5 * Math.sin((2 * Math.PI * timeSec) / 20) +
        noise() * 2,
    };
  }).filter((sample) => keepFrame(sample.frameIndex));
}

function detectedPeriod(samples: Sample[]): number {
  const filtered = bandPassSamples(samples, FPS, {
    fastSigmaSec: 0.45,
    fastRadiusSec: 1.35,
    slowSigmaSec: 2,
    slowRadiusSec: 6,
  });
  const component = estimateDominantPeriods(filtered, FPS, {
    minPeriodSec: 3,
    maxPeriodSec: 10,
    coarseStepSec: 0.1,
    maxComponents: 1,
    cycleWindowSec: MEASUREMENT_SEGMENT_SEC,
    minCycleCount: 2,
  })[0];
  if (!component) throw new Error("Fixture did not produce a usable period");
  return component.period;
}

describe("measurement pipeline regression telemetry", () => {
  test("ball and water telemetry recover the same 4.8 second wave at 20 FPS", () => {
    const ballPeriod = detectedPeriod(detectorTelemetry(4.8, 24, 11));
    const stripPeriod = detectedPeriod(detectorTelemetry(4.8, 13, 22));
    const resolution = resolveCalculationPeriod(ballPeriod, stripPeriod);

    expect(ballPeriod).toBeCloseTo(4.8, 1);
    expect(stripPeriod).toBeCloseTo(4.8, 1);
    expect(resolution.usedAverage).toBe(false);
  });

  test("period recovery survives regular gaps in detector output", () => {
    // Drop 1 of every 4 frames plus a one-second obstruction. Frame indices
    // remain on the original 20 FPS clock, as they do in Processing.
    const samples = detectorTelemetry(
      5.4,
      20,
      33,
      (frameIndex) =>
        frameIndex % 4 !== 0 &&
        !(frameIndex >= 260 && frameIndex < 280)
    );

    expect(samples.length / (DURATION_SEC * FPS)).toBeGreaterThan(0.7);
    expect(detectedPeriod(samples)).toBeCloseTo(5.4, 1);
  });

  test("usable disagreement selects observed evidence instead of an error or midpoint", () => {
    const ballPeriod = detectedPeriod(detectorTelemetry(4, 24, 44));
    const stripPeriod = detectedPeriod(detectorTelemetry(6, 14, 55));
    const resolution = selectJointCalculationPeriod(
      [{ period: ballPeriod, confidence: 0.8, powerShare: 1 }],
      [{ period: stripPeriod, confidence: 0.7 }]
    );

    expect(resolution.usedAverage).toBe(false);
    expect([ballPeriod, stripPeriod]).toContain(resolution.period);
    expect(resolution.period).not.toBeCloseTo(5, 1);
  });

  test("2x recording zoom preserves distance when focal length and ball pixels both double", () => {
    const baseFocalPx = 1200;
    const physicalBallDiameterM = 0.22;
    const basePixelDiameter = 40;
    const baseDistance = computeDistance(
      baseFocalPx,
      physicalBallDiameterM,
      basePixelDiameter
    );
    const zoomedDistance = computeDistance(
      applyZoomToFocalLength(baseFocalPx, 2),
      physicalBallDiameterM,
      basePixelDiameter * 2
    );

    expect(zoomedDistance).toBeCloseTo(baseDistance, 10);
  });
});
