export const MIN_COMPLETE_WAVE_CYCLES = 3;
export const MIN_CONSENSUS_STRIPS = 4;
export const STRIP_CONSENSUS_TOLERANCE = 0.1;
export const BALL_STRIP_AGREEMENT_TOLERANCE = 0.15;
export const MIN_WATER_STRIP_CONFIDENCE = 0.2;

export type WaterStripPeriodFit = {
  angleDeg: number;
  period: number;
  frequency: number;
  confidence: number;
  cycleCount: number;
  samples: number;
  meanUsableFraction: number;
};

export type WaterStripConsensus = {
  period: number;
  confidence: number;
  angleDeg: number;
  angleCount: number;
  samples: number;
  meanUsableFraction: number;
  fits: WaterStripPeriodFit[];
};

function relativeDifference(a: number, b: number): number {
  return Math.abs(a - b) / Math.max(0.001, (Math.abs(a) + Math.abs(b)) / 2);
}

function weightedMedian(
  values: { value: number; weight: number }[]
): number {
  const sorted = [...values].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, item) => sum + item.weight, 0);
  let running = 0;
  for (const item of sorted) {
    running += item.weight;
    if (running >= total / 2) return item.value;
  }
  return sorted[sorted.length - 1]?.value ?? NaN;
}

export function findWaterStripConsensus(
  fits: WaterStripPeriodFit[],
  minStrips: number = MIN_CONSENSUS_STRIPS,
  tolerance: number = STRIP_CONSENSUS_TOLERANCE
): WaterStripConsensus | null {
  const eligible = fits.filter(
    (fit) =>
      Number.isFinite(fit.period) &&
      fit.period > 0 &&
      fit.confidence > 0 &&
      fit.cycleCount >= MIN_COMPLETE_WAVE_CYCLES &&
      fit.meanUsableFraction >= 0.8
  );

  let best: WaterStripPeriodFit[] = [];
  let bestConfidence = -Infinity;

  for (const anchor of eligible) {
    const firstPass = eligible.filter(
      (fit) => relativeDifference(fit.period, anchor.period) <= tolerance
    );
    if (firstPass.length < minStrips) continue;

    const center = weightedMedian(
      firstPass.map((fit) => ({
        value: fit.period,
        weight: Math.max(0.001, fit.confidence),
      }))
    );
    const cluster = firstPass.filter(
      (fit) => relativeDifference(fit.period, center) <= tolerance
    );
    const confidence = cluster.reduce(
      (sum, fit) => sum + fit.confidence,
      0
    );

    if (
      cluster.length > best.length ||
      (cluster.length === best.length && confidence > bestConfidence)
    ) {
      best = cluster;
      bestConfidence = confidence;
    }
  }

  if (best.length < minStrips) return null;

  const period = weightedMedian(
    best.map((fit) => ({
      value: fit.period,
      weight: Math.max(0.001, fit.confidence),
    }))
  );
  const representative = [...best].sort((a, b) => {
    const aDistance = relativeDifference(a.period, period);
    const bDistance = relativeDifference(b.period, period);
    return aDistance - bDistance || b.confidence - a.confidence;
  })[0];

  return {
    period,
    confidence:
      best.reduce((sum, fit) => sum + fit.confidence, 0) / best.length,
    angleDeg: representative.angleDeg,
    angleCount: best.length,
    samples: Math.min(...best.map((fit) => fit.samples)),
    meanUsableFraction:
      best.reduce((sum, fit) => sum + fit.meanUsableFraction, 0) /
      best.length,
    fits: best,
  };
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
    relativeDifference(ballPeriod, stripPeriod) <= tolerance
  );
}
