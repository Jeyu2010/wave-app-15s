import { sampleTimeSeconds, type Sample } from "./signalAnalysis";

export type OutlierRejection = {
  samples: Sample[];
  /** How many samples were dropped as rapid movement. */
  rejected: number;
};

/** Deviations beyond this many robust sigmas are rapid movement, not wave. */
const REJECT_SIGMAS = 6;
const MAD_TO_SIGMA = 1.4826;
/** Never strip a track down past this fraction of its samples. */
const MIN_KEPT_FRACTION = 0.5;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

/**
 * Drops samples that jump away from their immediate neighbours — detection
 * spikes, splash, a frame where the tracker briefly caught something else.
 *
 * These are removed rather than smoothed. A low-pass would drag a spike into
 * the samples around it and shrink the wave at the same time, which is exactly
 * what the old band-pass did: it attenuated the real wave by 25-50 % depending
 * on its period. Dropping bad samples leaves the good ones untouched, so the
 * sine fit sees the motion as it was measured.
 *
 * Slow drift needs nothing here. The fit is `C + D*t + a*sin + b*cos`, and the
 * `D*t` term absorbs a linear trend exactly, however large.
 */
export function dropRapidOutliers(
  samples: Sample[],
  fps: number,
  options?: { rejectSigmas?: number }
): OutlierRejection {
  const sigmas = options?.rejectSigmas ?? REJECT_SIGMAS;
  if (samples.length < 5) return { samples: samples.slice(), rejected: 0 };

  const times = samples.map((sample) => sampleTimeSeconds(sample, fps));
  // Distance from the straight line joining the neighbours on either side.
  // A smooth wave barely leaves that line however steeply it is moving — the
  // gap is only its curvature over one frame — while a spike leaps off it.
  // Judging against a local median instead would flag the crest of every wave,
  // because a curve sits systematically above the median of its neighbours.
  const deviations = samples.map((sample, index) => {
    if (index === 0 || index === samples.length - 1) return 0;
    const before = samples[index - 1];
    const after = samples[index + 1];
    const span = times[index + 1] - times[index - 1];
    if (!(span > 0)) return 0;
    const fraction = (times[index] - times[index - 1]) / span;
    const expected = before.y + (after.y - before.y) * fraction;
    return Math.abs(sample.y - expected);
  });

  const centre = median(deviations);
  const spread = median(deviations.map((value) => Math.abs(value - centre)));
  const cut = centre + sigmas * MAD_TO_SIGMA * spread;
  // A flat MAD means the deviations are uniform, so nothing stands out.
  if (!(spread > 0)) return { samples: samples.slice(), rejected: 0 };

  // A spike also throws off the interpolation used to judge the samples on
  // either side of it, so those look deviant too even though their own values
  // are fine. Only the sample whose deviation exceeds both neighbours' is the
  // spike; dropping the rest would throw away good data around every one.
  const isSpike = (index: number): boolean =>
    deviations[index] > cut &&
    deviations[index] >= (deviations[index - 1] ?? 0) &&
    deviations[index] >= (deviations[index + 1] ?? 0);
  const kept = samples.filter((_unused, index) => !isSpike(index));
  // A noisy track has no clean subset to fall back on; keeping everything is
  // more honest than reporting a wave fitted to whatever survived.
  if (kept.length < samples.length * MIN_KEPT_FRACTION) {
    return { samples: samples.slice(), rejected: 0 };
  }
  return { samples: kept, rejected: samples.length - kept.length };
}
