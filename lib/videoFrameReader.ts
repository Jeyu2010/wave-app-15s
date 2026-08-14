import { NativeModules, Platform } from "react-native";
import { withTimeout } from "./asyncTimeout";

const VIDEO_READER_START_TIMEOUT_MS = 15000;
const VIDEO_READER_BATCH_TIMEOUT_MS = 15000;
const VIDEO_READER_CLOSE_TIMEOUT_MS = 8000;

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
  return withTimeout(
    nativeReader!.startVideoReader(videoUri, intervalMs, maxDurationSec),
    VIDEO_READER_START_TIMEOUT_MS,
    "Video reader start"
  );
}

export async function readTimestampedVideoFrameBatch(
  sessionId: string,
  batchSize: number = 8
): Promise<VideoFrameBatch> {
  if (!nativeReader?.readVideoFrameBatch) {
    throw new Error("Native timestamped video reader is unavailable");
  }
  return withTimeout(
    nativeReader.readVideoFrameBatch(sessionId, batchSize),
    VIDEO_READER_BATCH_TIMEOUT_MS,
    "Video frame batch"
  );
}

export async function closeTimestampedVideoReader(
  sessionId: string
): Promise<void> {
  if (!nativeReader?.closeVideoReader) return;
  await withTimeout(
    nativeReader.closeVideoReader(sessionId),
    VIDEO_READER_CLOSE_TIMEOUT_MS,
    "Video reader close"
  );
}
