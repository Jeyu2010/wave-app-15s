import type { ComponentType } from "react";
import {
  NativeSyntheticEvent,
  NativeModules,
  Platform,
  requireNativeComponent,
  StyleProp,
  UIManager,
  ViewStyle,
} from "react-native";
import type { CameraCaptureMetadata } from "./cameraZoom";

export type WaveDepthCameraReadyEvent = {
  maximumZoomFactor: number;
  intrinsicDeliveryAvailable: boolean;
};

export type WaveDepthRecordingFinishedEvent = {
  uri: string;
  durationMs: number;
  motionUri?: string;
  captureMetadata?: CameraCaptureMetadata;
};

export type WaveDepthCaptureErrorEvent = {
  message: string;
};

export type NativeWaveDepthCaptureProps = {
  style?: StyleProp<ViewStyle>;
  zoomFactor: number;
  maximumDurationSec: number;
  recordingRequested: boolean;
  onCameraReady?: (
    event: NativeSyntheticEvent<WaveDepthCameraReadyEvent>
  ) => void;
  onRecordingStarted?: (
    event: NativeSyntheticEvent<Record<string, never>>
  ) => void;
  onRecordingFinished?: (
    event: NativeSyntheticEvent<WaveDepthRecordingFinishedEvent>
  ) => void;
  onCaptureError?: (
    event: NativeSyntheticEvent<WaveDepthCaptureErrorEvent>
  ) => void;
};

function nativeCaptureViewIsRegistered(): boolean {
  if (
    Platform.OS !== "ios" ||
    NativeModules.WaveDepthCameraZoom == null
  ) {
    return false;
  }
  try {
    const managerWithAvailabilityCheck = UIManager as typeof UIManager & {
      hasViewManagerConfig?: (name: string) => boolean;
    };
    if (managerWithAvailabilityCheck.hasViewManagerConfig) {
      return managerWithAvailabilityCheck.hasViewManagerConfig(
        "WaveDepthCaptureView"
      );
    }
    return UIManager.getViewManagerConfig("WaveDepthCaptureView") != null;
  } catch {
    return false;
  }
}

/**
 * Expo Go and older installed builds do not contain the custom capture view.
 * Checking before render prevents React Native's fatal "view config not found"
 * red screen while preserving the calibrated native path in updated builds.
 */
export const isWaveDepthCaptureViewAvailable =
  nativeCaptureViewIsRegistered();

export const WaveDepthCaptureView: ComponentType<NativeWaveDepthCaptureProps> | null =
  isWaveDepthCaptureViewAvailable
    ? requireNativeComponent<NativeWaveDepthCaptureProps>(
        "WaveDepthCaptureView"
      )
    : null;
