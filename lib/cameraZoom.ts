import { NativeModules, Platform } from "react-native";

export type CameraZoomInfo = {
  currentZoomFactor: number;
  maximumZoomFactor: number;
};

export type CameraCaptureMetadata = {
  lensType: string;
  lensName: string;
  lensUniqueId: string;
  formatWidth: number;
  formatHeight: number;
  fieldOfViewDeg: number;
  baseFocalPx: number;
  effectiveFocalPx: number;
  principalPointX: number;
  principalPointY: number;
  zoomFactor: number;
  iso: number;
  exposureDurationSec: number;
  lensPosition: number;
  frameRate: number;
  focusLocked: boolean;
  exposureLocked: boolean;
  whiteBalanceLocked: boolean;
  intrinsicReferenceWidth?: number;
  intrinsicReferenceHeight?: number;
  intrinsicAvailable?: boolean;
  intrinsicSampleCount?: number;
  distortionCorrected?: boolean;
  sensorTimingSource?: "capture-host-clock";
};

type CameraZoomNativeModule = {
  getZoomInfo(): Promise<CameraZoomInfo>;
  prepareCapture(
    selectedLens: string,
    targetFps: number,
    zoomFactor: number
  ): Promise<CameraCaptureMetadata>;
};

const nativeModule = NativeModules.WaveDepthCameraZoom as
  | CameraZoomNativeModule
  | undefined;

export async function getCameraZoomInfo(): Promise<CameraZoomInfo> {
  if (Platform.OS !== "ios" || !nativeModule?.getZoomInfo) {
    return { currentZoomFactor: 1, maximumZoomFactor: 1 };
  }

  const info = await nativeModule.getZoomInfo();
  const maximumZoomFactor =
    Number.isFinite(info.maximumZoomFactor) && info.maximumZoomFactor >= 1
      ? info.maximumZoomFactor
      : 1;
  const currentZoomFactor =
    Number.isFinite(info.currentZoomFactor) && info.currentZoomFactor >= 1
      ? Math.min(info.currentZoomFactor, maximumZoomFactor)
      : 1;

  return { currentZoomFactor, maximumZoomFactor };
}

export async function prepareCameraCapture(
  selectedLens: string,
  targetFps: number = 30,
  zoomFactor: number = 1
): Promise<CameraCaptureMetadata | undefined> {
  if (Platform.OS !== "ios" || !nativeModule?.prepareCapture) {
    return undefined;
  }
  const metadata = await nativeModule.prepareCapture(
    selectedLens,
    targetFps,
    zoomFactor
  );
  if (
    !Number.isFinite(metadata.effectiveFocalPx) ||
    metadata.effectiveFocalPx <= 0 ||
    !Number.isFinite(metadata.formatWidth) ||
    metadata.formatWidth <= 0
  ) {
    return undefined;
  }
  return metadata;
}
