import {
  ballAndStripPeriodsAgree,
  BALL_STRIP_AGREEMENT_TOLERANCE,
  periodDifferenceRatio,
  selectBestWaterStripFit,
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
});
