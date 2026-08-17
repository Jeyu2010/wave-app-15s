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
