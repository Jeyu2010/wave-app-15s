export const MIN_COMPLETE_WAVE_CYCLES = 2;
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

export function periodDifferenceRatio(a: number, b: number): number {
  return Math.abs(a - b) / Math.max(0.001, (Math.abs(a) + Math.abs(b)) / 2);
}

export function selectBestWaterStripFit(
  fits: WaterStripPeriodFit[],
  minConfidence: number = MIN_WATER_STRIP_CONFIDENCE
): WaterStripPeriodFit | null {
  const eligible = fits
    .filter(
      (fit) =>
        Number.isFinite(fit.period) &&
        fit.period > 0 &&
        fit.confidence >= minConfidence &&
        fit.cycleCount >= MIN_COMPLETE_WAVE_CYCLES &&
        fit.meanUsableFraction >= 0.8
    )
    .sort((a, b) => {
      const scoreA = a.confidence * a.meanUsableFraction;
      const scoreB = b.confidence * b.meanUsableFraction;
      return (
        scoreB - scoreA ||
        b.samples - a.samples ||
        Math.abs(a.angleDeg) - Math.abs(b.angleDeg)
      );
    });

  return eligible[0] ?? null;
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
