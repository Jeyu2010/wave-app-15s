// Per-device rear-main-wide-lens calibration.
//
// Keys are the values `Device.modelId` from expo-device returns on iOS,
// e.g. "iPhone15,3" for iPhone 14 Pro Max. Each entry holds the
// physical focal length and sensor width in millimetres for the main
// (1x) wide camera. Combined with the captured image width in pixels:
//
//   f_px = (focalMM / sensorWidthMM) * imageWidthPx
//
// Sources: Apple specs + dxomark/Halide reverse-engineering writeups.
// Values are approximate (± a few percent) but vastly better than the
// universal `f_px ≈ imageWidth` assumption.

export type CameraCalibration = {
  mainFocalMM: number;
  mainSensorWidthMM: number;
};

export const IPHONE_CAMERA_LUT: Record<string, CameraCalibration> = {
  // iPhone 11 family
  "iPhone12,1": { mainFocalMM: 4.25, mainSensorWidthMM: 5.6 }, // iPhone 11
  "iPhone12,3": { mainFocalMM: 4.25, mainSensorWidthMM: 5.6 }, // 11 Pro
  "iPhone12,5": { mainFocalMM: 4.25, mainSensorWidthMM: 5.6 }, // 11 Pro Max

  // iPhone 12 family
  "iPhone13,1": { mainFocalMM: 4.20, mainSensorWidthMM: 5.6 }, // mini
  "iPhone13,2": { mainFocalMM: 4.20, mainSensorWidthMM: 5.6 }, // 12
  "iPhone13,3": { mainFocalMM: 5.10, mainSensorWidthMM: 5.6 }, // 12 Pro
  "iPhone13,4": { mainFocalMM: 5.10, mainSensorWidthMM: 5.6 }, // 12 Pro Max

  // iPhone 13 family
  "iPhone14,4": { mainFocalMM: 5.10, mainSensorWidthMM: 5.6 }, // mini
  "iPhone14,5": { mainFocalMM: 5.10, mainSensorWidthMM: 5.6 }, // 13
  "iPhone14,2": { mainFocalMM: 5.70, mainSensorWidthMM: 5.6 }, // 13 Pro
  "iPhone14,3": { mainFocalMM: 5.70, mainSensorWidthMM: 5.6 }, // 13 Pro Max

  // iPhone 14 family
  "iPhone14,7": { mainFocalMM: 5.10, mainSensorWidthMM: 5.6 }, // 14
  "iPhone14,8": { mainFocalMM: 5.10, mainSensorWidthMM: 5.6 }, // 14 Plus
  "iPhone15,2": { mainFocalMM: 6.86, mainSensorWidthMM: 6.86 }, // 14 Pro
  "iPhone15,3": { mainFocalMM: 6.86, mainSensorWidthMM: 6.86 }, // 14 Pro Max

  // iPhone 15 family
  "iPhone15,4": { mainFocalMM: 5.96, mainSensorWidthMM: 6.86 }, // 15
  "iPhone15,5": { mainFocalMM: 5.96, mainSensorWidthMM: 6.86 }, // 15 Plus
  "iPhone16,1": { mainFocalMM: 6.86, mainSensorWidthMM: 6.86 }, // 15 Pro
  "iPhone16,2": { mainFocalMM: 6.86, mainSensorWidthMM: 6.86 }, // 15 Pro Max

  // iPhone 16 family
  "iPhone17,3": { mainFocalMM: 5.96, mainSensorWidthMM: 6.86 }, // 16
  "iPhone17,4": { mainFocalMM: 5.96, mainSensorWidthMM: 6.86 }, // 16 Plus
  "iPhone17,1": { mainFocalMM: 6.86, mainSensorWidthMM: 6.86 }, // 16 Pro
  "iPhone17,2": { mainFocalMM: 6.86, mainSensorWidthMM: 6.86 }, // 16 Pro Max
};

export function lookupCamera(modelId: string | null): CameraCalibration | null {
  if (!modelId) return null;
  return IPHONE_CAMERA_LUT[modelId] ?? null;
}
