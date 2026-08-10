import { NativeModules, Platform } from "react-native";

export type TimestampedVideoFrame = {
  uri: string;
  frameIndex: number;
  timestampSec: number;
  requestedTimeSec: number;
};

export type VideoReaderInfo = {
  sessionId: string;
  durationMs: number;
  width: number;
  height: number;
  sourceFrameRate: number;
};

export type VideoFrameBatch = {
  frames: TimestampedVideoFrame[];
  done: boolean;
};

type NativeVideoReader = {
  startVideoReader(
    videoUri: string,
    intervalMs: number,
    maxDurationSec: number
  ): Promise<VideoReaderInfo>;
  readVideoFrameBatch(
    sessionId: string,
    batchSize: number
  ): Promise<VideoFrameBatch>;
  closeVideoReader(sessionId: string): Promise<void>;
};

const nativeReader = NativeModules.WaveDepthCameraZoom as
  | NativeVideoReader
  | undefined;

export function hasNativeTimestampedVideoReader(): boolean {
  return (
    Platform.OS === "ios" &&
    typeof nativeReader?.startVideoReader === "function" &&
    typeof nativeReader?.readVideoFrameBatch === "function"
  );
}

export async function startTimestampedVideoReader(
  videoUri: string,
  intervalMs: number,
  maxDurationSec: number
): Promise<VideoReaderInfo> {
  if (!hasNativeTimestampedVideoReader()) {
    throw new Error("Native timestamped video reader is unavailable");
  }
  return nativeReader!.startVideoReader(videoUri, intervalMs, maxDurationSec);
}

export async function readTimestampedVideoFrameBatch(
  sessionId: string,
  batchSize: number = 8
): Promise<VideoFrameBatch> {
  if (!nativeReader?.readVideoFrameBatch) {
    throw new Error("Native timestamped video reader is unavailable");
  }
  return nativeReader.readVideoFrameBatch(sessionId, batchSize);
}

export async function closeTimestampedVideoReader(
  sessionId: string
): Promise<void> {
  if (!nativeReader?.closeVideoReader) return;
  await nativeReader.closeVideoReader(sessionId);
}
