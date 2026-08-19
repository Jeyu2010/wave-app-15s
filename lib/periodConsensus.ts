/** Minimum complete wave cycles before a period counts as observed. */
export const MIN_COMPLETE_WAVE_CYCLES = 2;

/** One water grid cell's fitted period, before it becomes an estimate. */
export type WaterCellPeriodFit = {
  regionId?: string;
  period: number;
  frequency: number;
  confidence: number;
  cycleCount: number;
  samples: number;
  meanUsableFraction: number;
  periodUncertaintySec?: number;
  splitPeriodDifferenceSec?: number;
  /** How many of the cell's appearance channels agreed on this period. */
  agreeingChannels?: number;
  /** Which ones, as "cell:channel", for reporting. */
  channels?: string[];
};

/** Symmetric relative difference between two periods. */
export function periodDifferenceRatio(a: number, b: number): number {
  return Math.abs(a - b) / Math.max(0.001, (Math.abs(a) + Math.abs(b)) / 2);
}

/** One independent period measurement: a water grid cell, or the ball. */
export type PeriodEstimate = {
  period: number;
  /** How strong that signal was. Higher pulls the average harder. */
  strength: number;
  source: string;
};

export type PeriodRejection = PeriodEstimate & {
  reason: "harmonic" | "incompatible" | "out-of-band";
  /** Ratio to the consensus, so a rejection can be read at a glance. */
  ratioToConsensus: number;
};

export type PeriodConsensus = {
  period: number;
  accepted: PeriodEstimate[];
  rejected: PeriodRejection[];
  /** Summed strength behind the accepted estimates. */
  strength: number;
  /** Widest relative disagreement still inside the accepted set. */
  spread: number;
};

/** Two estimates this close are treated as the same wave. */
export const PERIOD_AGREEMENT_TOLERANCE = 0.15;
/** How close to a 2x or 3x multiple counts as a harmonic rather than a wave. */
export const HARMONIC_TOLERANCE = 0.12;
const HARMONIC_RATIOS = [2, 3];
const MIN_STRENGTH = 1e-4;

function isUsable(estimate: PeriodEstimate): boolean {
  return (
    Number.isFinite(estimate.period) &&
    estimate.period > 0 &&
    Number.isFinite(estimate.strength) &&
    estimate.strength >= 0
  );
}

function weightOf(estimate: PeriodEstimate): number {
  return Math.max(MIN_STRENGTH, estimate.strength);
}

function weightedMean(estimates: readonly PeriodEstimate[]): number {
  const total = estimates.reduce((sum, item) => sum + weightOf(item), 0);
  if (!(total > 0)) return 0;
  return (
    estimates.reduce((sum, item) => sum + item.period * weightOf(item), 0) /
    total
  );
}

function isHarmonicOf(
  period: number,
  consensus: number,
  harmonicTolerance: number
): boolean {
  return HARMONIC_RATIOS.some(
    (ratio) =>
      periodDifferenceRatio(period, consensus * ratio) <= harmonicTolerance ||
      periodDifferenceRatio(period, consensus / ratio) <= harmonicTolerance
  );
}

/**
 * Combines the independent period estimates from the four water grid cells and
 * the ball into one number.
 *
 * The consensus is seeded by whichever estimate carries the most agreeing
 * strength behind it, rather than by whichever happens to be strongest on its
 * own, so a single loud but wrong cell cannot set the answer. Estimates that
 * land near a 2x or 3x multiple of that consensus are recorded as harmonics
 * and dropped; anything else that disagrees is dropped as incompatible. Only
 * the survivors are averaged, weighted by signal strength.
 */
export function combinePeriodEstimates(
  estimates: readonly PeriodEstimate[],
  options?: {
    tolerance?: number;
    harmonicTolerance?: number;
    /** Periods outside this band are measured but never calculated with. */
    minPeriod?: number;
    maxPeriod?: number;
  }
): PeriodConsensus | null {
  const tolerance = options?.tolerance ?? PERIOD_AGREEMENT_TOLERANCE;
  const harmonicTolerance =
    options?.harmonicTolerance ?? HARMONIC_TOLERANCE;
  const minPeriod = options?.minPeriod ?? 0;
  const maxPeriod = options?.maxPeriod ?? Infinity;

  // Band rejection happens before anything else, so a period outside the
  // usable wave range can neither seed the consensus nor shift its average.
  // It is still reported, which is the point: the measurement is honest even
  // when it is not something the depth model can use.
  const outOfBand: PeriodRejection[] = [];
  const usable: PeriodEstimate[] = [];
  for (const estimate of estimates) {
    if (!isUsable(estimate)) continue;
    if (estimate.period < minPeriod || estimate.period > maxPeriod) {
      outOfBand.push({
        ...estimate,
        reason: "out-of-band",
        ratioToConsensus: 0,
      });
    } else {
      usable.push(estimate);
    }
  }
  if (usable.length === 0) return null;

  // Seed on how many independent estimates agree, not on how loud any one of
  // them is. Four cells landing together is far better evidence than a single
  // strong reading, and a lone loud signal is exactly the outlier this step
  // exists to reject. Strength only breaks ties here; it does the real work
  // later, inside the accepted group.
  let seed = usable[0];
  let bestCount = -1;
  let bestWeight = -Infinity;
  for (const candidate of usable) {
    let count = 0;
    let weight = 0;
    for (const other of usable) {
      if (periodDifferenceRatio(candidate.period, other.period) <= tolerance) {
        count++;
        weight += weightOf(other);
      }
    }
    if (count > bestCount || (count === bestCount && weight > bestWeight)) {
      bestCount = count;
      bestWeight = weight;
      seed = candidate;
    }
  }

  // Re-centre on the agreeing group before judging the rest, so the cut is
  // made against the group's consensus and not one arbitrary member.
  const consensusSeed = weightedMean(
    usable.filter(
      (item) => periodDifferenceRatio(seed.period, item.period) <= tolerance
    )
  );

  const accepted: PeriodEstimate[] = [];
  const rejected: PeriodRejection[] = [...outOfBand];
  for (const estimate of usable) {
    const ratioToConsensus =
      consensusSeed > 0 ? estimate.period / consensusSeed : 0;
    if (periodDifferenceRatio(estimate.period, consensusSeed) <= tolerance) {
      accepted.push(estimate);
    } else {
      rejected.push({
        ...estimate,
        reason: isHarmonicOf(estimate.period, consensusSeed, harmonicTolerance)
          ? "harmonic"
          : "incompatible",
        ratioToConsensus,
      });
    }
  }
  if (accepted.length === 0) return null;

  const period = weightedMean(accepted);
  const spread = accepted.reduce(
    (widest, item) =>
      Math.max(widest, periodDifferenceRatio(item.period, period)),
    0
  );
  return {
    period,
    accepted,
    rejected,
    strength: accepted.reduce((sum, item) => sum + item.strength, 0),
    spread,
  };
}
