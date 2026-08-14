export const MIN_COMPLETE_WAVE_CYCLES = 2;
export const BALL_STRIP_AGREEMENT_TOLERANCE = 0.15;
export const MIN_WATER_STRIP_CONFIDENCE = 0.2;

export type WaterStripPeriodFit = {
  regionId?: string;
  angleDeg: number;
  period: number;
  frequency: number;
  confidence: number;
  cycleCount: number;
  samples: number;
  meanUsableFraction: number;
  periodUncertaintySec?: number;
  splitPeriodDifferenceSec?: number;
  supportingRegions?: number;
};

function isEligibleWaterFit(
  fit: WaterStripPeriodFit,
  minConfidence: number
): boolean {
  return (
    Number.isFinite(fit.period) &&
    fit.period > 0 &&
    fit.confidence >= minConfidence &&
    fit.cycleCount >= MIN_COMPLETE_WAVE_CYCLES &&
    fit.meanUsableFraction >= 0.8 &&
    (fit.splitPeriodDifferenceSec === undefined ||
      fit.splitPeriodDifferenceSec <= Math.max(0.75, fit.period * 0.2))
  );
}

export function periodDifferenceRatio(a: number, b: number): number {
  return Math.abs(a - b) / Math.max(0.001, (Math.abs(a) + Math.abs(b)) / 2);
}

export function selectBestWaterStripFit(
  fits: WaterStripPeriodFit[],
  minConfidence: number = MIN_WATER_STRIP_CONFIDENCE
): WaterStripPeriodFit | null {
  const eligible = fits
    .filter((fit) => isEligibleWaterFit(fit, minConfidence))
    .map((fit) => {
      const consistent = fits.filter(
        (other) =>
          other !== fit &&
          isEligibleWaterFit(other, minConfidence) &&
          periodDifferenceRatio(fit.period, other.period) <=
            BALL_STRIP_AGREEMENT_TOLERANCE
      );
      const regionIds = new Set(
        [fit, ...consistent].map((item) => item.regionId ?? "legacy")
      );
      return { ...fit, supportingRegions: regionIds.size };
    })
    .filter((fit) => {
      const availableRegions = new Set(
        eligibleRegionIds(fits, minConfidence)
      ).size;
      return availableRegions < 2 || (fit.supportingRegions ?? 1) >= 2;
    })
    .sort((a, b) => {
      const stabilityA = 1 / (1 + (a.splitPeriodDifferenceSec ?? 0));
      const stabilityB = 1 / (1 + (b.splitPeriodDifferenceSec ?? 0));
      const scoreA =
        a.confidence * a.meanUsableFraction *
        Math.min(1.5, 0.75 + 0.25 * (a.supportingRegions ?? 1)) * stabilityA;
      const scoreB =
        b.confidence * b.meanUsableFraction *
        Math.min(1.5, 0.75 + 0.25 * (b.supportingRegions ?? 1)) * stabilityB;
      return (
        scoreB - scoreA ||
        b.samples - a.samples ||
        Math.abs(a.angleDeg) - Math.abs(b.angleDeg)
      );
    });

  return eligible[0] ?? null;
}

/**
 * Best-effort selector used only after the normal water validation fails.
 * It keeps the candidate tied to an observed signal, but permits sparse,
 * single-region evidence so processing can continue with a visible warning.
 */
export function selectRelaxedWaterStripFit(
  fits: WaterStripPeriodFit[],
  options?: {
    minCycleCount?: number;
    minUsableFraction?: number;
  }
): WaterStripPeriodFit | null {
  const minCycleCount = options?.minCycleCount ?? 0.75;
  const minUsableFraction = options?.minUsableFraction ?? 0.35;
  const candidates = fits
    .filter(
      (fit) =>
        Number.isFinite(fit.period) &&
        fit.period > 0 &&
        Number.isFinite(fit.confidence) &&
        fit.confidence >= 0 &&
        fit.cycleCount >= minCycleCount &&
        fit.meanUsableFraction >= minUsableFraction
    )
    .map((fit) => {
      const supportingRegions = new Set(
        fits
          .filter(
            (other) =>
              other !== fit &&
              other.cycleCount >= minCycleCount &&
              other.meanUsableFraction >= minUsableFraction &&
              periodDifferenceRatio(fit.period, other.period) <=
                BALL_STRIP_AGREEMENT_TOLERANCE
          )
          .map((other) => other.regionId ?? "legacy")
      );
      supportingRegions.add(fit.regionId ?? "legacy");
      return { ...fit, supportingRegions: supportingRegions.size };
    })
    .sort((a, b) => {
      const scoreA =
        Math.max(0.01, a.confidence) *
        a.meanUsableFraction *
        Math.min(1.25, 0.75 + 0.25 * (a.supportingRegions ?? 1));
      const scoreB =
        Math.max(0.01, b.confidence) *
        b.meanUsableFraction *
        Math.min(1.25, 0.75 + 0.25 * (b.supportingRegions ?? 1));
      return scoreB - scoreA || b.samples - a.samples;
    });

  return candidates[0] ?? null;
}

function eligibleRegionIds(
  fits: WaterStripPeriodFit[],
  minConfidence: number
): string[] {
  return fits
    .filter((fit) => isEligibleWaterFit(fit, minConfidence))
    .map((fit) => fit.regionId ?? "legacy");
}

/**
 * Keeps only stable, usable water fits from the same cross-validated period
 * cluster as the selected strip result. Joint ball/water selection must not
 * re-introduce an unsupported reflection or contaminated-region outlier that
 * the water selector already rejected.
 */
export function waterFitsSupportingSelection(
  fits: WaterStripPeriodFit[],
  selected: WaterStripPeriodFit,
  minConfidence: number = MIN_WATER_STRIP_CONFIDENCE,
  tolerance: number = BALL_STRIP_AGREEMENT_TOLERANCE
): WaterStripPeriodFit[] {
  return fits.filter(
    (fit) =>
      isEligibleWaterFit(fit, minConfidence) &&
      periodDifferenceRatio(fit.period, selected.period) <= tolerance
  );
}

export function ballAndStripPeriodsAgree(
  ballPeriod: number,
  stripPeriod: number,
  tolerance: number = BALL_STRIP_AGREEMENT_TOLERANCE
): boolean {
  return (
    Number.isFinite(ballPeriod) &&
    Number.isFinite(stripPeriod) &&
    ballPeriod > 0 &&
    stripPeriod > 0 &&
    periodDifferenceRatio(ballPeriod, stripPeriod) <= tolerance
  );
}

export function ballSpectrumAndStripPeriodAgree(
  ballPeriods: readonly number[],
  stripPeriod: number,
  tolerance: number = BALL_STRIP_AGREEMENT_TOLERANCE
): boolean {
  return ballPeriods.some((ballPeriod) =>
    ballAndStripPeriodsAgree(ballPeriod, stripPeriod, tolerance)
  );
}

export type CalculationPeriodResolution = {
  period: number;
  differenceRatio: number;
  usedAverage: boolean;
  selectionMethod?: "ball" | "water" | "shared";
  confidence?: number;
};

export type PeriodEvidence = {
  period: number;
  confidence: number;
  powerShare?: number;
  periodUncertaintySec?: number;
  source?: "ball" | "water";
};

function clampConfidence(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

/**
 * Conservative confidence for a period supported by both detectors.
 * The weaker detector caps the score. Disagreement beyond the accepted
 * boundary reduces it further, but never rejects an otherwise usable result.
 */
export function combinePeriodConfidence(
  ballConfidence: number,
  stripConfidence: number,
  differenceRatio: number,
  tolerance: number = BALL_STRIP_AGREEMENT_TOLERANCE
): number {
  const baseConfidence = Math.min(
    clampConfidence(ballConfidence),
    clampConfidence(stripConfidence)
  );
  if (baseConfidence === 0 || !Number.isFinite(differenceRatio)) return 0;

  const safeDifference = Math.max(0, differenceRatio);
  const safeTolerance = Math.max(0, tolerance);
  if (safeDifference <= safeTolerance) return baseConfidence;

  const disagreementMultiplier = Math.max(
    0.25,
    Math.min(1, safeTolerance / Math.max(0.001, safeDifference))
  );
  return baseConfidence * disagreementMultiplier;
}

export function resolveCalculationPeriod(
  ballPeriod: number,
  stripPeriod: number,
  tolerance: number = BALL_STRIP_AGREEMENT_TOLERANCE,
  ballConfidence: number = 1,
  stripConfidence: number = 1
): CalculationPeriodResolution {
  if (
    !Number.isFinite(ballPeriod) ||
    !Number.isFinite(stripPeriod) ||
    ballPeriod <= 0 ||
    stripPeriod <= 0
  ) {
    throw new Error("Periods must be finite and positive");
  }

  const differenceRatio = periodDifferenceRatio(ballPeriod, stripPeriod);
  if (differenceRatio <= tolerance) {
    return {
      period: ballPeriod,
      differenceRatio,
      usedAverage: false,
      selectionMethod: "shared",
      confidence: Math.min(
        clampConfidence(ballConfidence),
        clampConfidence(stripConfidence)
      ),
    };
  }
  const useWater = stripConfidence > ballConfidence;
  return {
    period: useWater ? stripPeriod : ballPeriod,
    differenceRatio,
    usedAverage: false,
    selectionMethod: useWater ? "water" : "ball",
    confidence: Math.max(
      clampConfidence(ballConfidence),
      clampConfidence(stripConfidence)
    ),
  };
}

function evidenceSupport(candidatePeriod: number, evidence: PeriodEvidence): number {
  const directDifference = periodDifferenceRatio(candidatePeriod, evidence.period);
  const uncertaintyRatio = Math.max(
    0.04,
    (evidence.periodUncertaintySec ?? 0) / Math.max(0.001, evidence.period)
  );
  const directWidth = Math.max(0.08, uncertaintyRatio * 2);
  const direct = Math.exp(-0.5 * (directDifference / directWidth) ** 2);
  const doubleDifference = periodDifferenceRatio(candidatePeriod, evidence.period * 2);
  const halfDifference = periodDifferenceRatio(candidatePeriod, evidence.period / 2);
  const harmonic =
    0.55 *
    Math.exp(
      -0.5 * (Math.min(doubleDifference, halfDifference) / 0.08) ** 2
    );
  return (
    clampConfidence(evidence.confidence) *
    (evidence.powerShare ?? 1) *
    Math.max(direct, harmonic)
  );
}

/**
 * Selects one observed spectral peak with support from both detectors.
 * Candidate periods come from the ball/water spectra; no numeric midpoint is
 * invented. Half/double-period support is discounted to resolve harmonics.
 */
export function selectJointCalculationPeriod(
  ballEvidence: PeriodEvidence[],
  waterEvidence: PeriodEvidence[],
  tolerance: number = BALL_STRIP_AGREEMENT_TOLERANCE
): CalculationPeriodResolution {
  const validBall = ballEvidence.filter(
    (item) => Number.isFinite(item.period) && item.period > 0
  );
  const validWater = waterEvidence.filter(
    (item) => Number.isFinite(item.period) && item.period > 0
  );
  if (validBall.length === 0 || validWater.length === 0) {
    throw new Error("Joint period selection needs ball and water evidence");
  }

  const pool: PeriodEvidence[] = [
    ...validBall.map((item) => ({ ...item, source: "ball" as const })),
    ...validWater.map((item) => ({ ...item, source: "water" as const })),
  ];
  let best:
    | { candidate: PeriodEvidence; score: number; ball: number; water: number }
    | undefined;
  for (const candidate of pool) {
    const ballSupport = Math.max(
      ...validBall.map((item) => evidenceSupport(candidate.period, item))
    );
    const waterSupport = Math.max(
      ...validWater.map((item) => evidenceSupport(candidate.period, item))
    );
    const ownSupport =
      clampConfidence(candidate.confidence) * (candidate.powerShare ?? 1);
    const score =
      0.55 * Math.min(ballSupport, waterSupport) +
      0.25 * Math.sqrt(ballSupport * waterSupport) +
      0.2 * ownSupport;
    if (!best || score > best.score) {
      best = { candidate, score, ball: ballSupport, water: waterSupport };
    }
  }
  const selected = best!;
  const primaryDifference = periodDifferenceRatio(
    validBall[0].period,
    validWater[0].period
  );
  const directShared =
    periodDifferenceRatio(selected.candidate.period, validBall[0].period) <=
      tolerance &&
    periodDifferenceRatio(selected.candidate.period, validWater[0].period) <=
      tolerance;
  return {
    period: selected.candidate.period,
    differenceRatio: primaryDifference,
    usedAverage: false,
    selectionMethod: directShared
      ? "shared"
      : selected.candidate.source ?? "ball",
    confidence: Math.min(selected.ball, selected.water),
  };
}
