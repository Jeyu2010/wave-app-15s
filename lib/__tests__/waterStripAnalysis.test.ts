import {
  ballAndStripPeriodsAgree,
  findWaterStripConsensus,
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

describe("water strip consensus", () => {
  test("accepts four agreeing angles and ignores unrelated angles", () => {
    const consensus = findWaterStripConsensus([
      fit(-3, 3.2),
      fit(-2, 3.3),
      fit(-1, 3.25),
      fit(0, 3.35),
      fit(1, 5.8),
      fit(2, 7.1),
      fit(3, 4.6),
    ]);

    expect(consensus).not.toBeNull();
    expect(consensus?.angleCount).toBe(4);
    expect(consensus?.period).toBeCloseTo(3.25, 1);
  });

  test("rejects three agreeing angles because four are required", () => {
    const consensus = findWaterStripConsensus([
      fit(-3, 3.2),
      fit(-2, 3.3),
      fit(-1, 3.25),
      fit(0, 5.2),
      fit(1, 6.1),
      fit(2, 7.1),
      fit(3, 4.6),
    ]);

    expect(consensus).toBeNull();
  });

  test("rejects fits with fewer than three cycles", () => {
    const consensus = findWaterStripConsensus(
      [-3, -2, -1, 0, 1, 2, 3].map((angle) =>
        fit(angle, 8.5, { cycleCount: 2.35 })
      )
    );

    expect(consensus).toBeNull();
  });

  test("rejects angles with more than twenty percent interference", () => {
    const consensus = findWaterStripConsensus([
      fit(-3, 3.2, { meanUsableFraction: 0.7 }),
      fit(-2, 3.3, { meanUsableFraction: 0.7 }),
      fit(-1, 3.25),
      fit(0, 3.35),
      fit(1, 3.3),
      fit(2, 3.2),
    ]);

    expect(consensus?.angleCount).toBe(4);
  });
});

describe("ball and strip agreement", () => {
  test("accepts periods within fifteen percent", () => {
    expect(ballAndStripPeriodsAgree(3.3, 3.7)).toBe(true);
  });

  test("rejects periods farther apart than fifteen percent", () => {
    expect(ballAndStripPeriodsAgree(3.3, 4.2)).toBe(false);
  });
});
