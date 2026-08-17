import {
  ANALYSIS_FRAME_RATE,
  ANALYSIS_SECTION_SEC,
} from "../../constants/measurement";
import { reconstructBallWorldPosition } from "../ballGeometry";
import {
  bandPassSamples,
  estimateDominantPeriods,
  Sample,
} from "../signalAnalysis";
import { applyZoomToFocalLength } from "../zoomCalibration";
import { combinePeriodEstimates } from "../periodConsensus";

const FPS = ANALYSIS_FRAME_RATE;
const DURATION_SEC = ANALYSIS_SECTION_SEC;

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
    cycleWindowSec: ANALYSIS_SECTION_SEC,
    minCycleCount: 2,
  })[0];
  if (!component) throw new Error("Fixture did not produce a usable period");
  return component.period;
}

describe("measurement pipeline regression telemetry", () => {
  test("ball and water telemetry recover the same 4.8 second wave at 20 FPS", () => {
    const ballPeriod = detectedPeriod(detectorTelemetry(4.8, 24, 11));
    const cellPeriod = detectedPeriod(detectorTelemetry(4.8, 13, 22));
    const consensus = combinePeriodEstimates([
      { source: "ball", period: ballPeriod, strength: 0.8 },
      { source: "r0c0", period: cellPeriod, strength: 0.6 },
    ])!;

    expect(ballPeriod).toBeCloseTo(4.8, 1);
    expect(cellPeriod).toBeCloseTo(4.8, 1);
    expect(consensus.period).toBeCloseTo(4.8, 1);
    expect(consensus.rejected).toHaveLength(0);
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

  test("three agreeing water cells outvote one disagreeing ball signal", () => {
    const ballPeriod = detectedPeriod(detectorTelemetry(4, 24, 44));
    const cellPeriod = detectedPeriod(detectorTelemetry(6, 14, 55));
    const consensus = combinePeriodEstimates([
      { source: "ball", period: ballPeriod, strength: 0.8 },
      { source: "r0c0", period: cellPeriod, strength: 0.4 },
      { source: "r0c1", period: cellPeriod, strength: 0.4 },
      { source: "r1c0", period: cellPeriod, strength: 0.4 },
    ])!;

    // No midpoint is invented: the answer is the agreeing group's average.
    expect(consensus.period).toBeCloseTo(cellPeriod, 5);
    expect(consensus.period).not.toBeCloseTo(5, 1);
    expect(consensus.rejected.map((item) => item.source)).toEqual(["ball"]);
  });

  test("2x recording zoom preserves range when focal length and ball pixels both double", () => {
    const baseFocalPx = 1200;
    const physicalDiameterM = 0.22;
    const basePixelDiameter = 40;
    const rangeAt = (focalPx: number, pixelDiameter: number) =>
      reconstructBallWorldPosition({
        xPx: 540,
        yPx: 960,
        pixelDiameter,
        focalPx,
        principalX: 540,
        principalY: 960,
        physicalDiameterM,
      }).rangeM;

    expect(
      rangeAt(applyZoomToFocalLength(baseFocalPx, 2), basePixelDiameter * 2)
    ).toBeCloseTo(rangeAt(baseFocalPx, basePixelDiameter), 10);
  });
});
