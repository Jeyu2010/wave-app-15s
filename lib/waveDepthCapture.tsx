import {
  NativeSyntheticEvent,
  requireNativeComponent,
  StyleProp,
  ViewStyle,
} from "react-native";
import { CameraCaptureMetadata } from "./cameraZoom";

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

type NativeWaveDepthCaptureProps = {
  style?: StyleProp<ViewStyle>;
  zoomFactor: number;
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

export const WaveDepthCaptureView =
  requireNativeComponent<NativeWaveDepthCaptureProps>("WaveDepthCaptureView");
