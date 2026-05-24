import { lookupCamera } from "./iphoneCameraTable";

// expo-device is a native module; older dev-client builds may not have
// it compiled in. Check the Expo module registry BEFORE require() so a
// missing native module degrades to "no device lookup" silently instead
// of red-boxing (expo-modules-core reports the error to RN's exception
// manager before our try/catch can swallow it).
function getDeviceModelId(): string | null {
  try {
    const expoGlobal = (globalThis as any).expo;
    if (!expoGlobal?.modules?.ExpoDevice) return null;
    const Device = require("expo-device");
    return Device?.modelId ?? null;
  } catch {
    return null;
  }
}

/**
 * Calculate distance from camera to an object of known size
 *
 * distance = (focalLengthPx * realDiameter) / pixelDiameter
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
 * Last-resort fallback focal length. Kept exported for backwards
 * compatibility with callers that haven't migrated to getFocalLengthPx.
 * Assumes iPhone main 1x and that f_px ≈ imageWidth (true only when the
 * physical focal length equals the sensor width).
 */
export const DEFAULT_FOCAL_LENGTH_PX = 1920;

export type FocalLengthResult = {
  focalPx: number;
  source: "device" | "default";
};

/**
 * Resolve focal length in pixels for the captured video, trying two
 * sources in order:
 *   1. Device-model lookup table (good — fixed per-phone calibration).
 *   2. Hardcoded default scaling (safety net — matches pre-fix behavior).
 *
 * `lensZoom` is the iPhone-facing zoom factor the user filmed at
 * (0.5 for ultrawide, 1 for main, 2 / 3 for telephoto). Apparent
 * pixel size of a fixed object scales linearly with zoom, so f_px
 * scales linearly with zoom too.
 *
 * `thumbnailUri` is accepted for forward compatibility with a future
 * EXIF or video-container metadata reader, but is currently unused.
 */
export async function getFocalLengthPx(
  _thumbnailUri: string,
  imageWidth: number,
  lensZoom: number = 1
): Promise<FocalLengthResult> {
  const cal = lookupCamera(getDeviceModelId());
  if (cal) {
    return {
      focalPx:
        (cal.mainFocalMM / cal.mainSensorWidthMM) * imageWidth * lensZoom,
      source: "device",
    };
  }

  return {
    focalPx: DEFAULT_FOCAL_LENGTH_PX * (imageWidth / 1920) * lensZoom,
    source: "default",
  };
}
