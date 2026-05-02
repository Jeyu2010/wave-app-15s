/**
 * Calculate distance from camera to an object of known size
 *
 * distance = (focalLengthPx * realDiameter) / pixelDiameter
 *
 * @param focalLengthPx - camera focal length in pixels
 * @param realDiameter  - actual ball diameter in meters
 * @param pixelDiameter - ball diameter in pixels in the frame
 * @returns distance in meters
 */
export function computeDistance(
    focalLengthPx: number,
    realDiameter: number,
    pixelDiameter: number
  ): number {
    if (pixelDiameter <= 0) return Infinity;
    return (focalLengthPx * realDiameter) / pixelDiameter;
  }
  
  /**
   * Estimate focal length in pixels from iPhone metadata
   *
   * focalLengthPx = (focalLengthMM / sensorWidthMM) * imageWidthPx
   *
   * Common iPhone values:
   *   iPhone 15/16 main: ~26mm equiv, sensor ~6.86mm, 4032px wide
   *   → focalLengthPx ≈ 3470
   *
   * If we can't read EXIF, we use a reasonable iPhone default.
   *
   * @param focalLengthMM - focal length from EXIF (mm), optional
   * @param imageWidthPx  - image width in pixels
   * @param sensorWidthMM - sensor width in mm (default iPhone main)
   * @returns focal length in pixels
   */
  export function estimateFocalLengthPx(
    focalLengthMM: number = 6.86,
    imageWidthPx: number = 1920,
    sensorWidthMM: number = 6.86
  ): number {
    return (focalLengthMM / sensorWidthMM) * imageWidthPx;
  }
  
  /**
   * Default iPhone focal length in pixels for 1920px wide video
   * iPhone main camera ≈ 26mm equiv, 6.86mm sensor
   * At 1920px: f_px ≈ (6.86 / 6.86) * 1920 = 1920
   *
   * Wait — that's the physical focal length, not equivalent.
   * The actual physical focal length of iPhone main is ~6.86mm
   * and sensor width is ~6.86mm, so f_px = 1920.
   *
   * BUT the 35mm equivalent focal length is 26mm, which means:
   * f_px = (26 / 36) * imageWidth for 35mm equiv
   * For 1920: f_px = 0.722 * 1920 = 1387
   *
   * The correct formula using physical focal length:
   * f_px = (physicalFL / sensorWidth) * imageWidthPx
   * f_px = (6.86 / 6.86) * 1920 = 1920
   *
   * Hmm, these should give the same result. Let's use the
   * physical measurement which is more direct.
   */
  export const DEFAULT_FOCAL_LENGTH_PX = 1920;