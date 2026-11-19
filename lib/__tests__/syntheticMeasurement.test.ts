/**
 * End-to-end check of the measurement brain on synthetic recordings.
 *
 * A pinhole camera above the water watches a floating ball ride linear waves
 * whose depth is chosen per section. Ball centres and water-cell signals are
 * generated exactly, so the true period, amplitude, range and depth of every
 * section are known. They then go through the same lib steps, in the same
 * order, that app/processing.tsx runs after tracking, and through the depth
 * solver results.tsx uses.
 */
import { G, G_ZS, Z_S } from "../../constants/physics";
import {
  ANALYSIS_FRAME_RATE,
  measurementTimeBounds,
} from "../../constants/measurement";
import { computeDepth, gOfZ } from "../depthSolver";
import { combinePeriodEstimates } from "../periodConsensus";
import {
  buildSectionScale,
  estimateBallPeriodComponents,
  measureSectionAmplitude,
  prepareSectionFrames,
  sectionAveragedPlacement,
  sectionPeriodEstimates,
  waterCellPeriodFits,
  waveSamples,
  type TrackedFrame,
  type WaterStripSample,
} from "../sectionAnalysis";
import { assessTemporalCoverage } from "../signalAnalysis";
import {
  correctReferenceAmplitudeForSurge,
  correctSectionAmplitudeForSurge,
} from "../verticalAmplitude";

const FPS = ANALYSIS_FRAME_RATE;
const IMAGE_W = 1080;
const IMAGE_H = 1920;
const BALL_DIAMETER_M = 0.3;
const CELLS = ["r0c0", "r0c1", "r1c0", "r1c1"];

type Scenario = {
  periodSec: number;
  /** True water depth under the ball, per section. */
  depthsM: number[];
  /** Horizontal camera-to-ball distance, per section. */
  distancesM: number[];
  referenceAmplitudeM: number;
  cameraHeightM: number;
  pitchDownDeg: number;
  rollDeg: number;
  focalPx: number;
  /** Ride the wave's toward/away orbit, not just its rise and fall. */
  surge: boolean;
  /**
   * Share of the time a wave washes over part of the ball, in bursts. The
   * vision engine then reports a smaller visible diameter while recovering
   * the whole ball's centre from PXD2.
   */
  coveredFraction: number;
  /**
   * The tracker sizes every blob this many pixels small, as when edge pixels
   * blend with the water and fail the colour match. Circling2 does not.
   */
  detectorBiasPx: number;
  centreNoisePx: number;
  diameterNoisePx: number;
  droppedFraction: number;
  splashes: number;
  driftMps: number;
  seed: number;
};

const BASE: Scenario = {
  periodSec: 8,
  depthsM: [depthForKh(Z_S, 8), 4.0, 2.8, 1.8],
  distancesM: [60, 45, 33, 25],
  referenceAmplitudeM: 0.3,
  cameraHeightM: 4,
  pitchDownDeg: 5,
  rollDeg: 3,
  focalPx: 2800,
  surge: true,
  coveredFraction: 0,
  detectorBiasPx: 0,
  centreNoisePx: 0,
  diameterNoisePx: 0,
  droppedFraction: 0,
  splashes: 0,
  driftMps: 0,
  seed: 7,
};
const REALISTIC: Partial<Scenario> = {
  detectorBiasPx: 0.6,
  centreNoisePx: 0.4,
  diameterNoisePx: 0.6,
  droppedFraction: 0.15,
  splashes: 12,
  driftMps: 0.03,
};

function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function gaussian(random: () => number): number {
  const u = Math.max(1e-12, random());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
}

/** Linear dispersion: ω²h/g = kh·tanh(kh), solved for kh. */
function khForDepth(depthM: number, periodSec: number): number {
  const target = ((2 * Math.PI) / periodSec) ** 2 * depthM / G;
  let lo = 1e-6;
  let hi = 20;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (mid * Math.tanh(mid) < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function depthForKh(kh: number, periodSec: number): number {
  return (kh * G * Math.tanh(kh)) / ((2 * Math.PI) / periodSec) ** 2;
}

/** World point (x right, y up, z away from shore) to image pixels. */
function project(scenario: Scenario, x: number, y: number, z: number) {
  const pitch = (scenario.pitchDownDeg * Math.PI) / 180;
  const roll = (scenario.rollDeg * Math.PI) / 180;
  const up = y - scenario.cameraHeightM;
  const down = -up * Math.cos(pitch) - z * Math.sin(pitch);
  const forward = -up * Math.sin(pitch) + z * Math.cos(pitch);
  const cameraX = x * Math.cos(roll) - down * Math.sin(roll);
  const cameraY = x * Math.sin(roll) + down * Math.cos(roll);
  const range = Math.hypot(cameraX, cameraY, forward);
  return {
    x: IMAGE_W / 2 + (scenario.focalPx * cameraX) / forward,
    y: IMAGE_H / 2 + (scenario.focalPx * cameraY) / forward,
    diameter:
      2 *
      scenario.focalPx *
      Math.tan(Math.asin(BALL_DIAMETER_M / 2 / range)),
  };
}

type Recording = {
  frames: TrackedFrame[];
  water: WaterStripSample[];
  /** What Circling2 would record, plus the ball's true range at that moment. */
  anchors: { x: number; y: number; diameter: number; rangeM: number }[];
  /** The ball's true range and apparent diameter averaged over each section. */
  meanRangeM: number[];
  meanDiameterPx: number[];
  trueKh: number[];
  trueAmplitudeM: number[];
};

/** Generates what the vision engine would hand back for a whole recording. */
function record(scenario: Scenario): Recording {
  const random = makeRandom(scenario.seed);
  const omega = (2 * Math.PI) / scenario.periodSec;
  const trueKh = scenario.depthsM.map((depth) =>
    khForDepth(depth, scenario.periodSec)
  );
  // Shoaling: the amplitude each depth must have for the method to be exact.
  const trueAmplitudeM = trueKh.map(
    (kh) => scenario.referenceAmplitudeM * Math.sqrt(G_ZS / gOfZ(kh))
  );
  const ballAt = (section: number, timeSec: number) => {
    const amplitude = trueAmplitudeM[section];
    const anchorSec = measurementTimeBounds(section).startSec;
    // Natural timing: Circling2 catches the ball wherever its swing has it.
    const phase = omega * timeSec;
    const rise = amplitude * Math.cos(phase);
    // Waves travel toward the shore camera; the surface orbit's horizontal
    // semi-axis is A/tanh(kh), a quarter cycle out of phase with the rise.
    const surge = scenario.surge
      ? -(amplitude / Math.tanh(trueKh[section])) * Math.sin(phase)
      : 0;
    const drift = scenario.driftMps * (timeSec - anchorSec);
    const lateral = 2 + drift;
    const away = scenario.distancesM[section] + surge;
    return {
      ...project(scenario, lateral, rise, away),
      rangeM: Math.hypot(lateral, scenario.cameraHeightM - rise, away),
    };
  };

  const frames: TrackedFrame[] = [];
  const water: WaterStripSample[] = [];
  const anchors: Recording["anchors"] = [];
  const meanRangeM: number[] = [];
  const meanDiameterPx: number[] = [];
  scenario.depthsM.forEach((_depth, section) => {
    const { startSec, endSec } = measurementTimeBounds(section);
    anchors.push(ballAt(section, startSec));
    const truth = Array.from({ length: (endSec - startSec) * FPS }, (_u, k) =>
      ballAt(section, startSec + k / FPS)
    );
    meanRangeM.push(
      truth.reduce((sum, ball) => sum + ball.rangeM, 0) / truth.length
    );
    meanDiameterPx.push(
      truth.reduce((sum, ball) => sum + ball.diameter, 0) / truth.length
    );
    // Covering bursts of 0.3–1 s, each hiding 20–80% of the ball.
    const covers: { from: number; to: number; visible: number }[] = [];
    for (let covered = 0; covered < scenario.coveredFraction * (endSec - startSec); ) {
      const length = 0.3 + 0.7 * random();
      const from = startSec + 0.5 + random() * (endSec - startSec - 1.5);
      covers.push({ from, to: from + length, visible: 0.2 + 0.6 * random() });
      covered += length;
    }
    for (let k = 0; k < (endSec - startSec) * FPS; k++) {
      const frameIndex = Math.round(startSec * FPS) + k;
      const timeSec = frameIndex / FPS;
      if (random() < scenario.droppedFraction) continue;
      const ball = ballAt(section, timeSec);
      const cover = covers.find((c) => timeSec >= c.from && timeSec < c.to);
      const visibleDiameter = cover
        ? ball.diameter * Math.sqrt(cover.visible)
        : ball.diameter;
      frames.push({
        frameIndex,
        timeSec,
        x: ball.x + gaussian(random) * scenario.centreNoisePx,
        y: ball.y + gaussian(random) * scenario.centreNoisePx,
        pixelDiameter:
          visibleDiameter -
          scenario.detectorBiasPx +
          gaussian(random) * scenario.diameterNoisePx,
        confidence: 0.6,
        partlyHidden: cover !== undefined,
      });
      CELLS.forEach((regionId, cell) => {
        const wave = Math.sin(omega * timeSec + cell * 0.7);
        water.push({
          frameIndex,
          timeSec,
          regionId,
          brightness: 0.04 * wave + 0.01 * gaussian(random),
          contrast: 10,
          saturation: 30 + 2 * wave + gaussian(random),
          hueShift: 2 * gaussian(random),
          rn: 0.3 + 0.002 * wave + 0.002 * gaussian(random),
          gn: 0.34 + 0.002 * gaussian(random),
          bn: 0.36 + 0.002 * gaussian(random),
          usableFraction: 0.9,
        });
      });
    }
  });
  for (let i = 0; i < scenario.splashes; i++) {
    frames[Math.floor(random() * frames.length)].y += 40;
  }
  return {
    frames,
    water,
    anchors,
    meanRangeM,
    meanDiameterPx,
    trueKh,
    trueAmplitudeM,
  };
}

type SectionResult = {
  rangeM: number;
  diameterPx: number;
  amplitudeM: number;
  depthM: number;
};

/** The post-tracking chain of app/processing.tsx, then results.tsx's solve. */
function analyse(scenario: Scenario, recording: Recording) {
  const orientation = {
    roll: (scenario.rollDeg * Math.PI) / 180,
    pitchDown: (scenario.pitchDownDeg * Math.PI) / 180,
  };
  const intrinsics = {
    fx: scenario.focalPx,
    fy: scenario.focalPx,
    cx: IMAGE_W / 2,
    cy: IMAGE_H / 2,
  };
  const sections = scenario.depthsM.map((_depth, section) => {
    const { startSec, endSec } = measurementTimeBounds(section);
    const anchor = recording.anchors[section];
    const scaleInput = {
      x: anchor.x,
      y: anchor.y,
      pixelDiameter: anchor.diameter,
      intrinsics,
      physicalDiameterM: BALL_DIAMETER_M,
      orientation,
    };
    const scale = buildSectionScale(scaleInput);
    if (!scale) throw new Error(`section ${section + 1} has no scale`);
    const prepared = prepareSectionFrames(
      recording.frames.filter(
        (frame) => frame.timeSec >= startSec && frame.timeSec < endSec
      ),
      {
        sectionRollRad: orientation.roll,
        sectionDiameterPx: scale.diameterPx,
        orientationAt: () => orientation,
        intrinsicsAt: () => intrinsics,
        physicalDiameterM: BALL_DIAMETER_M,
      }
    );
    return { scaleInput, scale, frames: prepared.frames };
  });
  const keptFrames = sections.reduce(
    (sum, section) => sum + section.frames.length,
    0
  );

  // Period: section 1's four water cells plus its ball, as Processing does.
  const reference = sections[0].frames;
  const coverage = assessTemporalCoverage(waveSamples(reference), FPS);
  const ballComponent = estimateBallPeriodComponents(
    waveSamples(reference),
    coverage
  )[0];
  const consensus = combinePeriodEstimates(
    sectionPeriodEstimates(
      waterCellPeriodFits(0, reference, coverage, recording.water),
      ballComponent
    )
  );
  if (!consensus) throw new Error("no period consensus");
  const periodSec = consensus.period;

  const apparent = sections.map(({ scaleInput, frames }, section) => {
    const averaged = sectionAveragedPlacement(
      frames,
      scaleInput,
      measurementTimeBounds(section).startSec,
      periodSec
    );
    const scale = buildSectionScale({
      ...scaleInput,
      x: averaged.x,
      y: averaged.y,
      pixelDiameter: averaged.diameterPx,
    });
    if (!scale) throw new Error(`section ${section + 1} has no scale`);
    const measured = measureSectionAmplitude(frames, periodSec, scale);
    if (!measured) throw new Error(`section ${section + 1} has no amplitude`);
    return { amplitudeM: measured.amplitudeM, scale };
  });
  const referenceAmplitude = correctReferenceAmplitudeForSurge(
    apparent[0].amplitudeM,
    apparent[0].scale.tanDepression
  );
  const results: SectionResult[] = apparent.map(({ amplitudeM, scale }, section) => {
    const corrected =
      section === 0
        ? referenceAmplitude
        : correctSectionAmplitudeForSurge(
            amplitudeM,
            scale.tanDepression,
            referenceAmplitude.amplitudeM
          );
    return {
      rangeM: scale.rangeM,
      diameterPx: scale.diameterPx,
      amplitudeM: corrected.amplitudeM,
      depthM: computeDepth(
        periodSec,
        referenceAmplitude.amplitudeM,
        corrected.amplitudeM
      ),
    };
  });
  return { periodSec, results, keptFrames };
}

function relativeError(measured: number, truth: number): number {
  return Math.abs(measured - truth) / truth;
}

function expectRecovered(
  overrides: Partial<Scenario>,
  tolerance: { depth: number; amplitude: number }
) {
  const scenario = { ...BASE, ...overrides };
  const recording = record(scenario);
  const { periodSec, results, keptFrames } = analyse(scenario, recording);

  expect(periodSec).toBeCloseTo(scenario.periodSec, 1);
  // Failures list the offending sections with their numbers, so a red test
  // says which section went wrong and by how much.
  const report = results.map((result, section) => ({
    section: section + 1,
    rangeError: relativeError(result.rangeM, recording.meanRangeM[section]),
    amplitudeError: relativeError(
      result.amplitudeM,
      recording.trueAmplitudeM[section]
    ),
    depthError: relativeError(result.depthM, scenario.depthsM[section]),
  }));
  expect(report.filter((row) => !(row.rangeError < 0.02))).toEqual([]);
  expect(
    report.filter((row) => !(row.amplitudeError < tolerance.amplitude))
  ).toEqual([]);
  expect(report.filter((row) => !(row.depthError < tolerance.depth))).toEqual(
    []
  );
  return { keptFrames, recording, results };
}

// Before the surge correction the same recordings came back up to 41% too
// shallow near shore, because the ball's toward/away swing read as height.
const TIGHT = { depth: 0.05, amplitude: 0.015 };

describe("synthetic recordings through the measurement brain", () => {
  test("a ball riding the wave's orbit gives back the true depths", () => {
    expectRecovered({}, TIGHT);
  });

  test("noise, lost frames, splashes and drift on top of the surge", () => {
    expectRecovered(REALISTIC, TIGHT);
  });

  test("a camera held low", () => {
    expectRecovered(
      { ...REALISTIC, cameraHeightM: 1.5, pitchDownDeg: 2 },
      TIGHT
    );
  });

  test("short-period wind chop", () => {
    expectRecovered(
      {
        ...REALISTIC,
        periodSec: 5,
        depthsM: [depthForKh(Z_S, 5), 1.6, 1.1, 0.7],
      },
      TIGHT
    );
  });

  test("a wave covering part of the ball does not throw those frames away", () => {
    const uncovered = expectRecovered(REALISTIC, TIGHT);
    const covered = expectRecovered(
      { ...REALISTIC, coveredFraction: 0.2 },
      TIGHT
    );
    // Same recording apart from the covering, so nearly every frame survives.
    expect(covered.keptFrames).toBeGreaterThan(uncovered.keptFrames * 0.98);
  });

  test("the scale is the section's average, not the anchor moment's", () => {
    const { recording, results } = expectRecovered(REALISTIC, TIGHT);
    // Circling2 caught the ball measurably nearer or farther than average...
    const anchorOffsets = recording.anchors.map((anchor, section) =>
      relativeError(anchor.diameter, recording.meanDiameterPx[section])
    );
    expect(Math.max(...anchorOffsets)).toBeGreaterThan(0.02);
    // ...yet each section's scale lands on the average, despite the tracker
    // sizing every blob 0.6 px small.
    results.forEach((result, section) => {
      expect(
        relativeError(result.diameterPx, recording.meanDiameterPx[section])
      ).toBeLessThan(0.01);
    });
  });

  test("a long 12 s ocean swell is measured, not rejected", () => {
    expectRecovered(
      {
        ...REALISTIC,
        periodSec: 12,
        depthsM: [depthForKh(Z_S, 12), 9, 6, 4],
      },
      TIGHT
    );
  });

  test("a 16 s groundswell", () => {
    expectRecovered(
      {
        ...REALISTIC,
        periodSec: 16,
        depthsM: [depthForKh(Z_S, 16), 15, 10, 6],
      },
      TIGHT
    );
  });
});
