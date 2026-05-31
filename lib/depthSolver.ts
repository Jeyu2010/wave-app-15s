import { G, Z_S, N_S, G_ZS } from "../constants/physics";

function nOfZ(z: number): number {
  return 0.5 * (1 + (2 * z) / Math.sinh(2 * z));
}

function gOfZ(z: number): number {
  return nOfZ(z) * Math.tanh(z);
}

// The peak of G(z) is at z ≈ 1.2
const Z_PEAK = 1.2;
const G_MAX = gOfZ(Z_PEAK);

/**
 * Bisection method — simple, robust, always converges.
 * Finds z in [lo, hi] where G(z) = P.
 * 'increasing' tells us whether G is rising or falling in this interval.
 */
function bisect(
  P: number,
  lo: number,
  hi: number,
  increasing: boolean
): number {
  const tol = 1e-12;
  const maxIter = 100;

  for (let i = 0; i < maxIter; i++) {
    const mid = (lo + hi) / 2;
    const val = gOfZ(mid);

    if (Math.abs(val - P) < tol) return mid;

    if (increasing) {
      // G is rising: if G(mid) < P, answer is to the right
      if (val < P) lo = mid;
      else hi = mid;
    } else {
      // G is falling: if G(mid) < P, answer is to the left
      if (val < P) hi = mid;
      else lo = mid;
    }
  }

  return (lo + hi) / 2;
}

/**
 * Solve G(z) = P for z
 *
 * Shallow branch (z < 1.2): G is increasing from 0 to G_MAX
 * Deep branch (z > 1.2): G is decreasing from G_MAX to 0.5
 */
function solveForZ(
  P: number,
  branch: "shallow" | "deep" = "shallow"
): number {
  if (P <= 0 || P > G_MAX + 0.001) {
    throw new Error(
      `P = ${P} is outside the valid range (0, ${G_MAX.toFixed(4)}). ` +
        `Check your amplitude ratio.`
    );
  }

  if (branch === "shallow") {
    // G rises from 0 to G_MAX on (0, 1.2)
    return bisect(P, 0.001, Z_PEAK, true);
  } else {
    // G falls from G_MAX to ~0.5 on (1.2, ∞). Unused by the app since z_s
    // now sits on the shallow branch — kept here for completeness.
    return bisect(P, Z_PEAK, 10, false);
  }
}

/**
 * Compute depth from wave measurements
 */
export function computeDepth(
  T: number,
  As: number,
  At: number,
  branch: "shallow" | "deep" = "shallow"
): number {
  const P = (As / At) ** 2 * G_ZS;
  const zt = solveForZ(P, branch);
  const omega = (2 * Math.PI) / T;
  const depth = (zt * G * Math.tanh(zt)) / (omega * omega);
  return depth;
}

/**
 * Compute depth profile from multiple amplitude measurements.
 * Reference z_s sits on the shallow/increasing branch (kh < 1.2), so every
 * measured point is solved on the shallow branch as well.
 */
export function computeProfile(
  T: number,
  As: number,
  points: { distance: number; amplitude: number }[]
): { distance: number; depth: number }[] {
  return points.map((pt) => ({
    distance: pt.distance,
    depth: computeDepth(T, As, pt.amplitude),
  }));
}