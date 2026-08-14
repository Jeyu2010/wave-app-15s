import {
  ballAndStripPeriodsAgree,
  ballSpectrumAndStripPeriodAgree,
  BALL_STRIP_AGREEMENT_TOLERANCE,
  combinePeriodConfidence,
  periodDifferenceRatio,
  resolveCalculationPeriod,
  selectJointCalculationPeriod,
  selectBestWaterStripFit,
  selectRelaxedWaterStripFit,
  waterFitsSupportingSelection,
  WaterStripPeriodFit,
} from "../waterStripAnalysis";

function fit(
  angleDeg: number,
  period: number,
  overrides: Partial<WaterStripPeriodFit> = {}
): WaterStripPeriodFit {
  return {
    angleDeg,
    period,
    frequency: 1 / period,
    confidence: 0.7,
    cycleCount: 5,
    samples: 500,
    meanUsableFraction: 0.95,
    ...overrides,
  };
}

describe("water strip angle selection", () => {
  test("chooses the cleanest, strongest single angle", () => {
    const best = selectBestWaterStripFit([
      fit(-3, 3.2, { confidence: 0.65 }),
      fit(-2, 3.3, { confidence: 0.82, meanUsableFraction: 0.96 }),
      fit(-1, 3.25, { confidence: 0.78 }),
      fit(0, 5.2, { confidence: 0.6 }),
    ]);

    expect(best?.angleDeg).toBe(-2);
    expect(best?.period).toBe(3.3);
  });

  test("allows exactly two complete cycles", () => {
    const best = selectBestWaterStripFit([
      fit(1, 9.8, { cycleCount: 2 }),
    ]);

    expect(best?.period).toBe(9.8);
  });

  test("rejects fits with fewer than two cycles", () => {
    const best = selectBestWaterStripFit([
      fit(0, 10.5, { cycleCount: 1.9 }),
    ]);

    expect(best).toBeNull();
  });

  test("rejects an angle with more than twenty percent interference", () => {
    const best = selectBestWaterStripFit([
      fit(-3, 3.2, { confidence: 0.9, meanUsableFraction: 0.7 }),
      fit(2, 3.3, { confidence: 0.65, meanUsableFraction: 0.9 }),
    ]);

    expect(best?.angleDeg).toBe(2);
  });

  test("relaxed selection keeps weak single-region evidence for diagnostics", () => {
    const fits = [
      fit(0, 6.2, {
        regionId: "left",
        confidence: 0.03,
        cycleCount: 1,
        meanUsableFraction: 0.45,
        samples: 24,
      }),
    ];

    expect(selectBestWaterStripFit(fits)).toBeNull();
    expect(selectRelaxedWaterStripFit(fits)?.period).toBe(6.2);
  });

  test("relaxed selection still rejects evidence shorter than three quarters of a cycle", () => {
    expect(
      selectRelaxedWaterStripFit([
        fit(0, 6.2, {
          confidence: 0.03,
          cycleCount: 0.74,
          meanUsableFraction: 0.45,
        }),
      ])
    ).toBeNull();
  });

  test("relaxed selection still rejects a mostly obstructed water strip", () => {
    expect(
      selectRelaxedWaterStripFit([
        fit(0, 6.2, {
          confidence: 0.03,
          cycleCount: 1,
          meanUsableFraction: 0.34,
        }),
      ])
    ).toBeNull();
  });
});

describe("ball and strip agreement", () => {
  test("accepts periods within fifteen percent", () => {
    expect(ballAndStripPeriodsAgree(3.3, 3.7)).toBe(true);
  });

  test("rejects periods farther apart than fifteen percent", () => {
    expect(ballAndStripPeriodsAgree(3.3, 4.2)).toBe(false);
  });

  test("includes the exact fifteen-percent boundary", () => {
    const ballPeriod = 1;
    const boundaryStripPeriod = 43 / 37;

    expect(periodDifferenceRatio(ballPeriod, boundaryStripPeriod)).toBeCloseTo(
      BALL_STRIP_AGREEMENT_TOLERANCE,
      12
    );
    expect(ballAndStripPeriodsAgree(ballPeriod, boundaryStripPeriod)).toBe(true);
    expect(
      ballAndStripPeriodsAgree(ballPeriod, boundaryStripPeriod + 0.0001)
    ).toBe(false);
  });

  test("checks strip evidence against actual ball spectral peaks", () => {
    expect(ballSpectrumAndStripPeriodAgree([4, 8.1], 8)).toBe(true);
    expect(ballSpectrumAndStripPeriodAgree([4, 4.4], 6)).toBe(false);
  });

  test("keeps the ball period when the measurements agree", () => {
    const resolution = resolveCalculationPeriod(4, 4.4);

    expect(resolution.period).toBe(4);
    expect(resolution.usedAverage).toBe(false);
  });

  test("does not invent a midpoint when measurements do not agree", () => {
    const resolution = resolveCalculationPeriod(4, 6);

    expect(resolution.period).toBe(4);
    expect(resolution.usedAverage).toBe(false);
    expect(resolution.differenceRatio).toBeCloseTo(0.4, 12);
  });

  test("joint selection chooses a measured peak supported by both spectra", () => {
    const resolution = selectJointCalculationPeriod(
      [
        { period: 4.1, confidence: 0.55, powerShare: 0.35 },
        { period: 7.9, confidence: 0.88, powerShare: 0.65 },
      ],
      [
        { period: 8.05, confidence: 0.82 },
        { period: 5.8, confidence: 0.3 },
      ]
    );

    expect([4.1, 7.9, 8.05, 5.8]).toContain(resolution.period);
    expect(resolution.period).toBeGreaterThan(7.5);
    expect(resolution.usedAverage).toBe(false);
  });

  test("water regions must cross-validate when several regions are available", () => {
    const best = selectBestWaterStripFit([
      fit(-1, 5, { regionId: "left", confidence: 0.8 }),
      fit(0, 5.1, { regionId: "right", confidence: 0.75 }),
      fit(1, 8, { regionId: "upper", confidence: 0.95 }),
    ]);

    expect(best?.period).toBeCloseTo(5, 1);
    expect(best?.supportingRegions).toBe(2);
  });

  test("an unstable region cannot cross-validate a stable fit", () => {
    const best = selectBestWaterStripFit([
      fit(-1, 5, { regionId: "left", confidence: 0.8 }),
      fit(0, 5.1, {
        regionId: "right",
        confidence: 0.9,
        splitPeriodDifferenceSec: 2,
      }),
      fit(1, 8, { regionId: "upper", confidence: 0.75 }),
    ]);

    expect(best).toBeNull();
  });

  test("joint evidence excludes unsupported water-period outliers", () => {
    const fits = [
      fit(-1, 5, { regionId: "left", confidence: 0.8 }),
      fit(0, 5.1, { regionId: "right", confidence: 0.75 }),
      fit(1, 8, { regionId: "upper", confidence: 0.98 }),
    ];
    const best = selectBestWaterStripFit(fits)!;
    const supporting = waterFitsSupportingSelection(fits, best);

    expect(supporting.map((item) => item.regionId).sort()).toEqual([
      "left",
      "right",
    ]);
    expect(supporting.some((item) => item.period === 8)).toBe(false);
  });

  test("combined confidence is capped by the weaker detector", () => {
    expect(combinePeriodConfidence(0.9, 0.7, 0.1)).toBeCloseTo(0.7, 10);
  });

  test("combined confidence decreases beyond the agreement boundary", () => {
    expect(combinePeriodConfidence(0.9, 0.8, 0.3)).toBeCloseTo(0.4, 10);
  });

  test("invalid input cannot produce a confidence badge", () => {
    expect(combinePeriodConfidence(NaN, 0.8, 0.1)).toBe(0);
    expect(combinePeriodConfidence(0.8, 0.8, NaN)).toBe(0);
  });
});
