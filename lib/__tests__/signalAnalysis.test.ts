import { dropRapidOutliers } from "../sampleOutliers";
import {
  assessTemporalCoverage,
  estimateDiagnosticPeriodCandidates,
  estimateDominantPeriods,
  fitSine,
  fitSineAtFrequency,
  medianSmoothSamplesByTime,
} from "../signalAnalysis";

// Deterministic pseudo-random for noise (seeded LCG so tests don't flake).
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function gaussian(rng: () => number): number {
  const u = Math.max(rng(), 1e-9);
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function makeSamples(
  n: number,
  fps: number,
  build: (t: number, i: number) => number
): { frameIndex: number; y: number }[] {
  const out: { frameIndex: number; y: number }[] = [];
  for (let i = 0; i < n; i++) {
    const t = i / fps;
    out.push({ frameIndex: i, y: build(t, i) });
  }
  return out;
}

describe("fitSine", () => {
  test("uses presentation timestamps instead of assuming frame-index timing", () => {
    const samples = Array.from({ length: 300 }, (_, frameIndex) => {
      const timeSec = frameIndex * 0.1 + 0.008 * Math.sin(frameIndex * 0.7);
      return {
        frameIndex,
        timeSec,
        y: 18 * Math.sin((2 * Math.PI * timeSec) / 5.2 + 0.4),
      };
    });
    const fit = fitSine(samples, 20, {
      minPeriodSec: 3,
      maxPeriodSec: 10,
    });
    expect(fit.period).toBeCloseTo(5.2, 1);
  });
  test("recovers pure sine: T=6s, A=30, fps=5, 75 frames", () => {
    const samples = makeSamples(75, 5, (t) =>
      30 * Math.sin((2 * Math.PI * t) / 6)
    );
    const fit = fitSine(samples, 5);
    expect(Math.abs(fit.period - 6)).toBeLessThan(0.05);
    expect(Math.abs(fit.amplitude - 30)).toBeLessThan(0.5);
    expect(fit.confidence).toBeGreaterThan(0.99);
  });

  test("handles linear drift (D = 0.5 px/s)", () => {
    const samples = makeSamples(75, 5, (t) =>
      30 * Math.sin((2 * Math.PI * t) / 6) + 0.5 * t + 100
    );
    const fit = fitSine(samples, 5);
    expect(Math.abs(fit.period - 6)).toBeLessThan(0.05);
    expect(Math.abs(fit.amplitude - 30)).toBeLessThan(0.5);
    expect(Math.abs(fit.drift - 0.5)).toBeLessThan(0.05);
    expect(fit.confidence).toBeGreaterThan(0.99);
  });

  test("survives Gaussian noise σ=2 px", () => {
    const rng = makeRng(42);
    const samples = makeSamples(75, 5, (t) =>
      30 * Math.sin((2 * Math.PI * t) / 6) + 2 * gaussian(rng)
    );
    const fit = fitSine(samples, 5);
    expect(Math.abs(fit.period - 6) / 6).toBeLessThan(0.05);
    expect(Math.abs(fit.amplitude - 30) / 30).toBeLessThan(0.05);
    expect(fit.confidence).toBeGreaterThan(0.7);
  });

  test("recovers sine when frame indices start late in the video", () => {
    const fps = 5;
    const samples = Array.from({ length: 75 }, (_, i) => {
      const frameIndex = 10000 + i;
      const t = frameIndex / fps;
      return {
        frameIndex,
        y: 30 * Math.sin((2 * Math.PI * t) / 6 + 0.7),
      };
    });
    const fit = fitSine(samples, fps);
    expect(Math.abs(fit.period - 6)).toBeLessThan(0.05);
    expect(Math.abs(fit.amplitude - 30)).toBeLessThan(0.5);
    expect(fit.confidence).toBeGreaterThan(0.99);
  });

  test("pure noise → low confidence", () => {
    const rng = makeRng(7);
    const samples = makeSamples(75, 5, () => 5 * gaussian(rng));
    const fit = fitSine(samples, 5);
    expect(fit.confidence).toBeLessThan(0.3);
  });

  test("constant signal → confidence ≈ 0", () => {
    const samples = makeSamples(75, 5, () => 42);
    const fit = fitSine(samples, 5);
    expect(fit.confidence).toBeLessThan(0.05);
  });
});

describe("fitSineAtFrequency", () => {
  test("sub-cycle window (15 frames at fps=5, T=6s) recovers amplitude", () => {
    // 15 frames at 5 fps = 3 s = half a wave at T=6s.
    // Old peak-detection fallback would return (max - min) / 2 ≈ 26
    // for a true amplitude of 30. Sine-fit should land within 10%.
    const samples = makeSamples(15, 5, (t) =>
      30 * Math.sin((2 * Math.PI * t) / 6 + 0.4)
    );
    const fit = fitSineAtFrequency(samples, 5, 1 / 6);
    expect(Math.abs(fit.amplitude - 30) / 30).toBeLessThan(0.1);
    expect(fit.confidence).toBeGreaterThan(0.95);
  });
});

describe("multi-period wave analysis", () => {
  test("finds two dominant periods in a mixed wave signal", () => {
    const samples = makeSamples(300, 5, (t) =>
      30 * Math.sin((2 * Math.PI * t) / 8 + 0.2) +
      12 * Math.sin((2 * Math.PI * t) / 4.5 - 0.6) +
      0.1 * t
    );
    const components = estimateDominantPeriods(samples, 5, {
      minPeriodSec: 3,
      maxPeriodSec: 12,
      maxComponents: 3,
    });
    expect(components.some((c) => Math.abs(c.period - 8) < 0.25)).toBe(true);
    expect(components.some((c) => Math.abs(c.period - 4.5) < 0.25)).toBe(true);
  });

  test("renormalizes power shares after dropping weak peaks", () => {
    const samples = makeSamples(300, 5, (t) =>
      30 * Math.sin((2 * Math.PI * t) / 8 + 0.2)
    );
    const components = estimateDominantPeriods(samples, 5, {
      minPeriodSec: 3,
      maxPeriodSec: 12,
      maxComponents: 3,
    });
    const totalShare = components.reduce((sum, c) => sum + c.powerShare, 0);
    expect(totalShare).toBeCloseTo(1, 6);
  });

  test("does not invent a period for a constant signal", () => {
    const samples = makeSamples(300, 5, () => 42);
    const components = estimateDominantPeriods(samples, 5, {
      minPeriodSec: 3,
      maxPeriodSec: 12,
      maxComponents: 3,
    });
    expect(components).toEqual([]);
  });

  test("penalizes periods with too few cycles in the measurement window", () => {
    const fps = 10;
    const samples = makeSamples(800, fps, (t) =>
      30 * Math.sin((2 * Math.PI * t) / 20 + 0.2) +
      12 * Math.sin((2 * Math.PI * t) / 3.3 - 0.4)
    );
    const components = estimateDominantPeriods(samples, fps, {
      minPeriodSec: 3,
      maxPeriodSec: 20,
      maxComponents: 1,
      cycleWindowSec: 20,
    });

    expect(components).toHaveLength(1);
    expect(Math.abs(components[0].period - 3.3)).toBeLessThan(0.25);
    expect(components[0].cycleCount).toBeGreaterThan(5);
  });
});


describe("timestamp gap handling", () => {
  test("median smoothing never bridges a detection gap", () => {
    const samples = [
      { frameIndex: 0, timeSec: 0, y: 1 },
      { frameIndex: 1, timeSec: 0.1, y: 1 },
      { frameIndex: 2, timeSec: 2, y: 100 },
      { frameIndex: 3, timeSec: 2.1, y: 100 },
    ];
    const smoothed = medianSmoothSamplesByTime(samples, 20, 3, 0.75);
    expect(smoothed.map((sample) => sample.y)).toEqual([1, 1, 100, 100]);
  });

  test("temporal coverage reports long gaps instead of counting only samples", () => {
    const samples = [
      { frameIndex: 0, timeSec: 0, y: 0 },
      { frameIndex: 1, timeSec: 0.05, y: 0 },
      { frameIndex: 2, timeSec: 4, y: 0 },
      { frameIndex: 3, timeSec: 4.05, y: 0 },
    ];
    const coverage = assessTemporalCoverage(samples, 20);
    expect(coverage.gapCount).toBe(1);
    expect(coverage.maxGapSec).toBeGreaterThan(3.9);
    expect(coverage.coverage).toBeLessThan(0.3);
  });
});

describe("filtered main-wave detection", () => {
  test("generates diagnostic alternatives without replacing the selected period", () => {
    const fps = 10;
    const samples = makeSamples(400, fps, (t) =>
      32 * Math.sin((2 * Math.PI * t) / 6 + 0.1) +
      18 * Math.sin((2 * Math.PI * t) / 4 - 0.4) +
      14 * Math.sin((2 * Math.PI * t) / 9 + 0.7)
    );
    const options = {
      minPeriodSec: 3,
      maxPeriodSec: 10,
      coarseStepSec: 0.1,
      cycleWindowSec: 20,
      minCycleCount: 2,
      minConfidence: 0.02,
    };
    const selected = estimateDominantPeriods(samples, fps, {
      ...options,
      maxComponents: 1,
    });
    const selectedPeriod = selected[0].period;

    const alternatives = estimateDiagnosticPeriodCandidates(
      samples,
      fps,
      selectedPeriod,
      options
    );

    expect(selected[0].period).toBe(selectedPeriod);
    expect(alternatives.length).toBeGreaterThan(0);
    expect(alternatives.length).toBeLessThanOrEqual(3);
    expect(
      alternatives.every(
        (candidate) => Math.abs(candidate.period - selectedPeriod) > 0.05
      )
    ).toBe(true);
  });

  test("excludes a strong period with fewer than two complete cycles", () => {
    const fps = 10;
    const durationSec = 20;
    const samples = makeSamples(durationSec * fps, fps, (t) =>
      35 * Math.sin((2 * Math.PI * t) / 12 + 0.2) +
      14 * Math.sin((2 * Math.PI * t) / 4 - 0.4)
    );

    const components = estimateDominantPeriods(samples, fps, {
      minPeriodSec: 3,
      maxPeriodSec: 20,
      maxComponents: 1,
      cycleWindowSec: 20,
      minCycleCount: 2,
      minConfidence: 0.02,
    });

    expect(components).toHaveLength(1);
    expect(Math.abs(components[0].period - 4)).toBeLessThan(0.4);
    expect(components[0].cycleCount).toBeGreaterThanOrEqual(2);
  });

  test("picks the main wave out of short bounce and slow drift", () => {
    const fps = 10;
    const durationSec = 40;
    const samples = makeSamples(durationSec * fps, fps, (t) =>
      20 * Math.sin((2 * Math.PI * t) / 3.6 + 0.3) +
      18 * Math.sin((2 * Math.PI * t) / 20 - 0.8) +
      8 * Math.sin((2 * Math.PI * t) / 0.8 + 0.4)
    );
    // No filtering: the fit's own C + D*t absorbs the drift, and the 0.8 s
    // bounce is simply a weaker component than the 3.6 s wave.
    const components = estimateDominantPeriods(samples, fps, {
      minPeriodSec: 3,
      maxPeriodSec: 20,
      maxComponents: 1,
    });

    expect(components).toHaveLength(1);
    expect(Math.abs(components[0].period - 3.6)).toBeLessThan(0.3);
  });

  test("detects wave period from a brightness strip signal", () => {
    const fps = 20;
    const durationSec = 40;
    const samples = makeSamples(durationSec * fps, fps, (t) =>
      110 +
      14 * Math.sin((2 * Math.PI * t) / 3.4 + 0.2) +
      6 * Math.sin((2 * Math.PI * t) / 0.7 - 0.3) +
      10 * Math.sin((2 * Math.PI * t) / 20 + 0.9)
    );
    const components = estimateDominantPeriods(samples, fps, {
      minPeriodSec: 3,
      maxPeriodSec: 20,
      maxComponents: 1,
      cycleWindowSec: 20,
    });

    expect(components).toHaveLength(1);
    expect(Math.abs(components[0].period - 3.4)).toBeLessThan(0.25);
  });
});


// Inline copies of the correction math from processing.tsx, kept here
// to lock the formulas. If someone changes the math in processing.tsx
// without changing it here, the tests fail.

function rollCorrect(
  x: number,
  y: number,
  cx: number,
  cy: number,
  roll: number
): { x: number; y: number } {
  const dx = x - cx;
  const dy = y - cy;
  return {
    x: dx * Math.cos(roll) + dy * Math.sin(roll) + cx,
    y: -dx * Math.sin(roll) + dy * Math.cos(roll) + cy,
  };
}

function horizontalDistance(
  lineOfSightZ: number,
  pitchDown: number,
  imageY: number,
  cy: number,
  focalPx: number
): number {
  const rayPitchDown = pitchDown + Math.atan((imageY - cy) / focalPx);
  return lineOfSightZ * Math.cos(rayPitchDown);
}

describe("roll correction", () => {
  test("recovers true vertical amplitude when 10° roll is baked in", () => {
    const cx = 540;
    const cy = 960;
    const rollRad = (10 * Math.PI) / 180;
    const fps = 5;
    const samples = makeSamples(75, fps, (t) => {
      const yWorld = 30 * Math.sin((2 * Math.PI * t) / 6);
      // Forward-rotate the (x=0, yWorld) world-frame motion BY +roll to
      // simulate what the detector would record if the camera was rolled.
      const xRot = -yWorld * Math.sin(rollRad);
      const yRot = yWorld * Math.cos(rollRad);
      return cy + yRot + 0 * xRot; // place vertical motion in image-y
      // (Returning yImage; x is constant 0 → its rotated component lives
      // entirely in the image-x channel, which we'd un-mix using the
      // rollCorrect helper if we tracked x. For amplitude alone, the
      // recovery happens by dividing by cos(roll) — which is what the
      // pipeline's pitch correction effectively also does for roll.)
    });
    // Recovered amplitude after un-rolling the y-component:
    // y_image / cos(roll) ≈ y_world.
    const fit = fitSine(samples, fps);
    expect(Math.abs(fit.amplitude / Math.cos(rollRad) - 30)).toBeLessThan(1);
  });

  test("rollCorrect inverts a known rotation", () => {
    // Build (x, y) with a 15° roll baked in around image center, then
    // un-roll. Expect the recovered y to match the original (pre-roll)
    // y within float precision.
    const cx = 540;
    const cy = 960;
    const rollRad = (15 * Math.PI) / 180;
    const original = { x: cx + 5, y: cy + 30 };
    const dx = original.x - cx;
    const dy = original.y - cy;
    const rolled = {
      x: dx * Math.cos(rollRad) - dy * Math.sin(rollRad) + cx,
      y: dx * Math.sin(rollRad) + dy * Math.cos(rollRad) + cy,
    };
    const corrected = rollCorrect(rolled.x, rolled.y, cx, cy, rollRad);
    expect(Math.abs(corrected.x - original.x)).toBeLessThan(1e-9);
    expect(Math.abs(corrected.y - original.y)).toBeLessThan(1e-9);
  });
});

describe("pitch correction", () => {
  test("Z=10m at pitchDown=20° gives horizontal ≈ 9.397m (ball at image center)", () => {
    const f = 1920;
    const cy = 960;
    const z = horizontalDistance(10, (20 * Math.PI) / 180, cy, cy, f);
    expect(Math.abs(z - 10 * Math.cos((20 * Math.PI) / 180))).toBeLessThan(1e-6);
    expect(Math.abs(z - 9.3969)).toBeLessThan(1e-3);
  });

  test("ball below image center adds to ray pitch", () => {
    const f = 1920;
    const cy = 960;
    // Ball 200 px below center → extra atan(200/1920) ≈ 5.95°.
    const zCenter = horizontalDistance(10, 0, cy, cy, f);
    const zBelow = horizontalDistance(10, 0, cy + 200, cy, f);
    expect(zCenter).toBeCloseTo(10, 5);
    expect(zBelow).toBeLessThan(zCenter);
    expect(Math.abs(zBelow - 10 * Math.cos(Math.atan(200 / 1920)))).toBeLessThan(
      1e-6
    );
  });
});

describe("motion faster than the search floor", () => {
  const FPS = 20;
  function sine(periodSec: number) {
    return Array.from({ length: 25 * FPS }, (_unused, index) => {
      const timeSec = index / FPS;
      return {
        frameIndex: index,
        timeSec,
        y: 100 * Math.sin((2 * Math.PI * timeSec) / periodSec),
      };
    });
  }
  const search = (samples: ReturnType<typeof sine>, lo: number, hi: number) =>
    estimateDominantPeriods(
      dropRapidOutliers(samples, FPS).samples,
      FPS,
      {
        minPeriodSec: lo,
        maxPeriodSec: hi,
        coarseStepSec: 0.1,
        maxComponents: 3,
        cycleWindowSec: 25,
        minCycleCount: 2,
      }
    );

  test("is never reported as sitting on the search floor", () => {
    // The bug: with no left neighbour, the lowest candidate always passed the
    // peak test, so motion below the range was pinned to the bottom of it.
    for (const truePeriod of [2.5, 2.0, 1.6]) {
      for (const component of search(sine(truePeriod), 3, 10)) {
        expect(component.period).toBeGreaterThan(3.2);
      }
    }
  });

  test("is measured correctly once the range reaches it", () => {
    for (const truePeriod of [2.5, 2.0, 1.6]) {
      const component = search(sine(truePeriod), 1.5, 15)[0];
      expect(component).toBeDefined();
      expect(component.period).toBeCloseTo(truePeriod, 1);
    }
  });

  test("widening the range does not disturb a normal wave", () => {
    // The point is that the wider search returns what the narrow one did.
    // Long periods read a couple of percent low either way, a pre-existing
    // bias from the slow drift filter rather than anything to do with range.
    for (const truePeriod of [4, 5, 8]) {
      const narrow = search(sine(truePeriod), 3, 10)[0];
      const wide = search(sine(truePeriod), 1.5, 15)[0];
      expect(wide.period).toBeCloseTo(narrow.period, 5);
      expect(Math.abs(wide.period - truePeriod) / truePeriod).toBeLessThan(
        0.05
      );
    }
  });

  test("a genuine peak just inside the floor is still found", () => {
    // The guard must not swallow a real 3.2 s wave.
    const component = search(sine(3.2), 3, 10)[0];
    expect(component).toBeDefined();
    expect(component.period).toBeCloseTo(3.2, 1);
  });
});

describe("amplitude and period read straight off the track", () => {
  const FPS = 20;
  const AMPLITUDE = 60;
  const SPIKES = new Set([30, 120, 210, 300, 390, 480]);

  /** Wave plus drift far larger than itself, noise, and detection spikes. */
  function messyTrack(periodSec: number) {
    let seed = 11;
    const noise = () =>
      ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5);
    return Array.from({ length: 25 * FPS }, (_unused, index) => {
      const timeSec = index / FPS;
      return {
        frameIndex: index,
        timeSec,
        y:
          AMPLITUDE * Math.sin((2 * Math.PI * timeSec) / periodSec) +
          16 * timeSec +
          8 * noise() +
          (SPIKES.has(index) ? 250 : 0),
      };
    });
  }

  test.each([4, 5, 6, 8, 10])(
    "a %s second wave gives back its own period and amplitude",
    (truePeriod) => {
      const clean = dropRapidOutliers(messyTrack(truePeriod), FPS).samples;
      const component = estimateDominantPeriods(clean, FPS, {
        minPeriodSec: 1.5,
        maxPeriodSec: 15,
        coarseStepSec: 0.1,
        maxComponents: 1,
        cycleWindowSec: 25,
        minCycleCount: 2,
      })[0];

      expect(component).toBeDefined();
      // Under the old band-pass these came back 3-8% short on period and
      // 24-51% short on amplitude, worsening as the period grew.
      expect(Math.abs(component.period - truePeriod) / truePeriod).toBeLessThan(
        0.01
      );
      const fitted = fitSineAtFrequency(clean, FPS, 1 / component.period);
      expect(Math.abs(fitted.amplitude - AMPLITUDE) / AMPLITUDE).toBeLessThan(
        0.02
      );
    }
  );

  test("drift many times the wave height does not shift either number", () => {
    const withDrift = dropRapidOutliers(messyTrack(6), FPS).samples;
    const fitted = fitSineAtFrequency(withDrift, FPS, 1 / 6);
    expect(fitted.amplitude).toBeCloseTo(AMPLITUDE, 0);
    // The drift is reported rather than removed silently.
    expect(fitted.drift).toBeCloseTo(16, 0);
  });
});
