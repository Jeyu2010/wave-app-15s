import { G_ZS, Z_S } from "../constants/physics";
import { gOfZ, Z_PEAK } from "./depthSolver";

/**
 * Step 11's fixed-scale amplitude path.
 *
 * Tracked centres are projected onto the image direction that corresponds to
 * real vertical motion, fitted as a sine in pixels, and converted to metres
 * once per section using the section's fixed PXD2. Holding the scale fixed
 * keeps per-frame diameter noise out of the amplitude, but it means the
 * camera-geometry term has to be applied explicitly — see below.
 */

/** Below this the vertical signal is too foreshortened to trust. */
export const MIN_PITCH_COSINE = 0.2;

/**
 * Projects an image point onto the gravity-vertical direction, in pixels.
 *
 * Gravity in camera axes (x right, y down, z forward) is
 * `(-sin roll·cos pitch, cos roll·cos pitch, sin pitch)`, so its in-image
 * component points along `(-sin roll, cos roll)`. This returns the upward
 * component, which is that direction negated.
 */
export function verticalImageSignal(
  xPx: number,
  yPx: number,
  rollRad: number
): number {
  return xPx * Math.sin(rollRad) - yPx * Math.cos(rollRad);
}

/**
 * Depth along the optical axis for a ball at `rangeM` seen at (xPx, yPx).
 * Transverse image scale goes as Z/f, not R/f; near the axis they agree, and
 * this keeps an off-centre ball honest.
 */
export function opticalDepthM(
  rangeM: number,
  xPx: number,
  yPx: number,
  principalX: number,
  principalY: number,
  focalPx: number,
  focalYPx: number
): number {
  const rayX = (xPx - principalX) / Math.max(1e-9, focalPx);
  const rayY = (yPx - principalY) / Math.max(1e-9, focalYPx);
  return rangeM / Math.hypot(rayX, rayY, 1);
}

/**
 * Metres of real transverse motion per pixel of image motion at the ball.
 * Equals RD1/PXD2 in the small-angle limit, which is the form the
 * specification quotes; this is the same quantity computed from the exact
 * sphere-geometry range instead.
 */
export function metresPerPixel(
  opticalDepth: number,
  focalPx: number
): number {
  if (!(focalPx > 0) || !Number.isFinite(opticalDepth)) return 0;
  return opticalDepth / focalPx;
}

/**
 * Converts a fitted pixel semi-amplitude into metres.
 *
 * A ball rising by δ moves `(f/Z)·δ·cos(pitch)` pixels along the vertical
 * image direction: tilting the camera down foreshortens vertical motion,
 * because part of it runs along the line of sight instead of across it. So the
 * pixel amplitude has to be divided by cos(pitch), not multiplied by it.
 *
 * This is why the fixed-scale path cannot simply reuse the per-frame world
 * reconstruction with PXD2 substituted in: that reconstruction infers range
 * from apparent size, so pinning the size also pins the range and hides the
 * range change that vertical motion produces. Doing so understates the
 * amplitude by cos²(pitch).
 */
export function pixelAmplitudeToMetres(
  pixelAmplitude: number,
  metresPerPixelAtBall: number,
  pitchDownRad: number
): number {
  if (!Number.isFinite(pixelAmplitude) || pixelAmplitude < 0) return 0;
  const pitchCosine = Math.max(
    MIN_PITCH_COSINE,
    Math.abs(Math.cos(pitchDownRad))
  );
  return (pixelAmplitude * metresPerPixelAtBall) / pitchCosine;
}

/**
 * How much a floating ball's surge inflates its measured vertical amplitude.
 *
 * A ball on a wave does not only rise and fall: it also rides toward and away
 * from the shore, by A/tanh(kh) at the surface and a quarter cycle out of step
 * with the rise. From a camera above the water, a ball moving away is seen
 * nearer the horizon, exactly as if it had risen, so the surge leaks into
 * q(t). With the line of sight dipping by β below horizontal, the rise moves
 * the ball across that line by A·cos β and the surge by (A/tanh kh)·sin β.
 * Being a quarter cycle apart they add in quadrature, so once the 1/cos β of
 * pixelAmplitudeToMetres is applied the fitted amplitude is
 *
 *   A_measured = A · sqrt(1 + (tan β / tanh kh)²)
 *
 * The leak grows near shore (small kh, so a large orbit) and with a high
 * camera or a close ball (large β). It assumes the waves run along the line
 * of sight, i.e. the camera faces the incoming waves.
 */
export function surgeLeakFactor(tanDepression: number, kh: number): number {
  if (!Number.isFinite(tanDepression) || !(kh > 0)) return 1;
  const ratio = tanDepression / Math.tanh(kh);
  return Math.sqrt(1 + ratio * ratio);
}

export type SurgeCorrectedAmplitude = {
  /** Vertical semi-amplitude with the surge removed, metres. */
  amplitudeM: number;
  /** The kh the correction was evaluated at. */
  kh: number;
  /** Measured amplitude divided by the corrected one. */
  leakFactor: number;
};

/**
 * Section 1 is pinned at the reference depth Z_S, so its kh, and with it the
 * size of its surge, is known outright.
 */
export function correctReferenceAmplitudeForSurge(
  measuredAmplitudeM: number,
  tanDepression: number
): SurgeCorrectedAmplitude {
  const leakFactor = surgeLeakFactor(tanDepression, Z_S);
  return { amplitudeM: measuredAmplitudeM / leakFactor, kh: Z_S, leakFactor };
}

/**
 * A later section's depth is the unknown being measured, so how much surge
 * leaked into it is unknown too. Both are found together: the kh at which the
 * surge-corrected amplitude At satisfies the shoaling relation the depth
 * solver inverts, G(kh) = (As/At)²·G(Z_S). On the shallow branch G rises and
 * the leak falls with kh, so there is at most one such kh, and bisection
 * finds it. Handing the returned amplitude to computeDepth reproduces it.
 */
export function correctSectionAmplitudeForSurge(
  measuredAmplitudeM: number,
  tanDepression: number,
  referenceAmplitudeM: number
): SurgeCorrectedAmplitude {
  if (!(measuredAmplitudeM > 0) || !(referenceAmplitudeM > 0)) {
    return { amplitudeM: measuredAmplitudeM, kh: NaN, leakFactor: 1 };
  }
  // Negative while kh is too shallow to explain the corrected amplitude.
  const mismatch = (kh: number) =>
    gOfZ(kh) * measuredAmplitudeM ** 2 -
    G_ZS * referenceAmplitudeM ** 2 * surgeLeakFactor(tanDepression, kh) ** 2;
  // With no shallow-branch solution the section lies beyond what the solver
  // can place. Its leak is then evaluated at the branch's deep end, where it
  // is smallest, and the depth solve rejects the section as it always has.
  let kh = Z_PEAK;
  if (mismatch(Z_PEAK) > 0) {
    let lo = 1e-6;
    let hi = Z_PEAK;
    for (let i = 0; i < 100; i++) {
      const mid = (lo + hi) / 2;
      if (mismatch(mid) < 0) lo = mid;
      else hi = mid;
    }
    kh = (lo + hi) / 2;
  }
  const leakFactor = surgeLeakFactor(tanDepression, kh);
  return { amplitudeM: measuredAmplitudeM / leakFactor, kh, leakFactor };
}
