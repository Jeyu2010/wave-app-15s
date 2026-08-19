import {
  combinePeriodEstimates,
  type PeriodEstimate,
} from "../periodConsensus";

function cell(
  source: string,
  period: number,
  strength: number
): PeriodEstimate {
  return { source, period, strength };
}

/** Four grid cells plus the ball, the five numbers step 17 combines. */
function fiveEstimates(
  periods: [number, number, number, number, number],
  strengths: [number, number, number, number, number] = [
    0.5, 0.5, 0.5, 0.5, 0.5,
  ]
): PeriodEstimate[] {
  const sources = ["r0c0", "r0c1", "r1c0", "r1c1", "ball"];
  return periods.map((period, index) =>
    cell(sources[index], period, strengths[index])
  );
}

describe("combining the five period estimates", () => {
  test("averages estimates that agree", () => {
    const consensus = combinePeriodEstimates(
      fiveEstimates([5.0, 5.1, 4.9, 5.05, 4.95])
    )!;
    expect(consensus.period).toBeCloseTo(5.0, 2);
    expect(consensus.accepted).toHaveLength(5);
    expect(consensus.rejected).toHaveLength(0);
  });

  test("leans toward the stronger signals", () => {
    const weak = combinePeriodEstimates(
      fiveEstimates([4.0, 6.0, 6.0, 6.0, 6.0], [0.9, 0.1, 0.1, 0.1, 0.1])
    )!;
    // 4.0 is >15% from 6.0, so it is not in the accepted group at all.
    expect(weak.period).toBeCloseTo(6.0, 5);

    // Within the accepted group, strength decides where the mean lands.
    const leaning = combinePeriodEstimates([
      cell("r0c0", 5.0, 0.9),
      cell("ball", 5.4, 0.1),
    ])!;
    expect(leaning.period).toBeGreaterThan(5.0);
    expect(leaning.period).toBeLessThan(5.1);
  });

  test("a single loud but isolated cell cannot set the answer", () => {
    const consensus = combinePeriodEstimates(
      fiveEstimates([5.0, 5.05, 4.95, 5.1, 9.0], [0.2, 0.2, 0.2, 0.2, 5.0])
    )!;
    expect(consensus.period).toBeCloseTo(5.02, 1);
    expect(consensus.rejected.map((item) => item.source)).toEqual(["ball"]);
  });
});

describe("harmonic rejection", () => {
  test("drops a double-period estimate and names it a harmonic", () => {
    const consensus = combinePeriodEstimates(
      fiveEstimates([5.0, 5.1, 4.95, 10.05, 5.0])
    )!;
    expect(consensus.period).toBeCloseTo(5.01, 1);
    expect(consensus.rejected).toHaveLength(1);
    expect(consensus.rejected[0].reason).toBe("harmonic");
    expect(consensus.rejected[0].ratioToConsensus).toBeCloseTo(2, 1);
  });

  test("drops a half-period estimate too", () => {
    const consensus = combinePeriodEstimates(
      fiveEstimates([6.0, 6.1, 5.9, 3.02, 6.05])
    )!;
    expect(consensus.period).toBeCloseTo(6.01, 1);
    expect(consensus.rejected[0].reason).toBe("harmonic");
    expect(consensus.rejected[0].ratioToConsensus).toBeCloseTo(0.5, 1);
  });

  test("recognises a third-period harmonic", () => {
    const consensus = combinePeriodEstimates(
      fiveEstimates([9.0, 9.1, 8.9, 3.02, 9.0])
    )!;
    expect(consensus.rejected[0].reason).toBe("harmonic");
  });

  test("separates an incompatible estimate from a harmonic one", () => {
    const consensus = combinePeriodEstimates(
      fiveEstimates([5.0, 5.05, 4.95, 10.0, 7.3])
    )!;
    const byReason = Object.fromEntries(
      consensus.rejected.map((item) => [item.source, item.reason])
    );
    expect(byReason["r1c1"]).toBe("harmonic");
    expect(byReason["ball"]).toBe("incompatible");
    expect(consensus.accepted).toHaveLength(3);
  });

  test("a harmonic never contributes to the average", () => {
    const withHarmonic = combinePeriodEstimates(
      fiveEstimates([5.0, 5.0, 5.0, 5.0, 10.0])
    )!;
    const withoutIt = combinePeriodEstimates([
      cell("r0c0", 5, 0.5),
      cell("r0c1", 5, 0.5),
      cell("r1c0", 5, 0.5),
      cell("r1c1", 5, 0.5),
    ])!;
    expect(withHarmonic.period).toBeCloseTo(withoutIt.period, 10);
  });
});

describe("degenerate inputs", () => {
  test("returns null when there is nothing usable", () => {
    expect(combinePeriodEstimates([])).toBeNull();
    expect(
      combinePeriodEstimates([
        cell("ball", NaN, 1),
        cell("r0c0", 0, 1),
        cell("r0c1", -3, 1),
      ])
    ).toBeNull();
  });

  test("works from the ball alone when every cell failed", () => {
    const consensus = combinePeriodEstimates([cell("ball", 6.2, 0.4)])!;
    expect(consensus.period).toBeCloseTo(6.2, 6);
    expect(consensus.accepted).toHaveLength(1);
    expect(consensus.spread).toBeCloseTo(0, 10);
  });

  test("works from the water cells alone when the ball failed", () => {
    const consensus = combinePeriodEstimates([
      cell("r0c0", 4.4, 0.3),
      cell("r0c1", 4.5, 0.3),
      cell("r1c0", 4.6, 0.3),
    ])!;
    expect(consensus.period).toBeCloseTo(4.5, 5);
  });

  test("tolerates zero-strength estimates without dividing by zero", () => {
    const consensus = combinePeriodEstimates([
      cell("r0c0", 5, 0),
      cell("ball", 5.05, 0),
    ])!;
    expect(Number.isFinite(consensus.period)).toBe(true);
    expect(consensus.period).toBeCloseTo(5.025, 3);
  });

  test("reports how tightly the survivors agree", () => {
    const tight = combinePeriodEstimates(
      fiveEstimates([5.0, 5.01, 4.99, 5.0, 5.0])
    )!;
    const loose = combinePeriodEstimates(
      fiveEstimates([5.0, 5.4, 4.65, 5.2, 4.8])
    )!;
    expect(tight.spread).toBeLessThan(0.01);
    expect(loose.spread).toBeGreaterThan(tight.spread);
  });
});

describe("out-of-band periods", () => {
  const BAND = { minPeriod: 3, maxPeriod: 10 };

  test("a fast estimate is reported but never calculated with", () => {
    const consensus = combinePeriodEstimates(
      [
        cell("r0c0", 5.0, 0.5),
        cell("r0c1", 5.1, 0.5),
        cell("r1c0", 4.9, 0.5),
        cell("r1c1", 5.05, 0.5),
        cell("ball", 1.8, 0.9),
      ],
      BAND
    )!;
    expect(consensus.period).toBeCloseTo(5.01, 1);
    const dropped = consensus.rejected.find((item) => item.source === "ball")!;
    expect(dropped.reason).toBe("out-of-band");
    expect(dropped.period).toBe(1.8);
  });

  test("a loud out-of-band estimate cannot seed the consensus", () => {
    // Band rejection happens before seeding, so strength cannot rescue it.
    const consensus = combinePeriodEstimates(
      [
        cell("r0c0", 6.0, 0.1),
        cell("ball", 1.6, 9.0),
      ],
      BAND
    )!;
    expect(consensus.period).toBeCloseTo(6.0, 9);
    expect(consensus.accepted).toHaveLength(1);
    expect(consensus.rejected[0].reason).toBe("out-of-band");
  });

  test("rejects the long end of the band too", () => {
    const consensus = combinePeriodEstimates(
      [cell("r0c0", 5, 0.5), cell("r0c1", 13, 0.5)],
      BAND
    )!;
    expect(consensus.period).toBeCloseTo(5, 9);
    expect(consensus.rejected[0].reason).toBe("out-of-band");
  });

  test("returns nothing when every estimate is out of band", () => {
    expect(
      combinePeriodEstimates(
        [cell("ball", 1.7, 0.8), cell("r0c0", 1.75, 0.6)],
        BAND
      )
    ).toBeNull();
  });

  test("without a band nothing is excluded", () => {
    const consensus = combinePeriodEstimates([
      cell("ball", 1.8, 0.5),
      cell("r0c0", 1.85, 0.5),
    ])!;
    expect(consensus.period).toBeCloseTo(1.825, 3);
    expect(consensus.rejected).toHaveLength(0);
  });
});
