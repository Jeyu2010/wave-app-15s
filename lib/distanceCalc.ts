import {
  lookupCamera,
  isIPhoneModelId,
  IPHONE_FALLBACK_RATIO,
} from "./iphoneCameraTable";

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
  source: "device" | "iphone-fallback" | "default";
};

/**
 * Resolve focal length in pixels for the captured 1× main-wide video,
 * trying three sources in order:
 *   1. Device-model lookup table (best — fixed per-phone calibration).
 *   2. iPhone-family fallback (decent — modelId looks like an iPhone but
 *      isn't in the LUT yet, e.g. a brand new release; we use the
 *      iPhone-average ratio rather than the generic narrow-FOV default).
 *   3. Hardcoded default scaling (last resort — non-iPhone or no device
 *      info; matches pre-fix behavior).
 *
 * `thumbnailUri` is accepted for forward compatibility with a future
 * EXIF or video-container metadata reader, but is currently unused.
 */
export async function getFocalLengthPx(
  _thumbnailUri: string,
  imageWidth: number
): Promise<FocalLengthResult> {
  const modelId = getDeviceModelId();
  const cal = lookupCamera(modelId);
  if (cal) {
    return {
      focalPx: (cal.mainFocalMM / cal.mainSensorWidthMM) * imageWidth,
      source: "device",
    };
  }

  if (isIPhoneModelId(modelId)) {
    return {
      focalPx: IPHONE_FALLBACK_RATIO * imageWidth,
      source: "iphone-fallback",
    };
  }

  return {
    focalPx: DEFAULT_FOCAL_LENGTH_PX * (imageWidth / 1920),
    source: "default",
  };
}
