export const MEASUREMENT_SEGMENT_SEC = 30;
export const BALL_MOVEMENT_SEC = 5;
export const MEASUREMENT_CYCLE_SEC =
  MEASUREMENT_SEGMENT_SEC + BALL_MOVEMENT_SEC;
export const MIN_RECORDING_DURATION_MS = MEASUREMENT_SEGMENT_SEC * 1000;
export const ANALYSIS_FRAME_INTERVAL_MS = 50;
export const ANALYSIS_FRAME_RATE = 1000 / ANALYSIS_FRAME_INTERVAL_MS;
export const MAX_ANALYZED_DURATION_SEC = 150;
export const MAX_ANALYSIS_FRAMES =
  ANALYSIS_FRAME_RATE * MAX_ANALYZED_DURATION_SEC;

// Tracking thresholds are expressed in real time so a future FPS change
// cannot silently make detection more or less strict.
export const WATER_STRIP_MIN_DURATION_SEC = 3;
export const TRACK_LOST_TOLERANCE_SEC = 0.5;
export const POSITION_MEDIAN_WINDOW_SEC = 0.25;
export const DIAMETER_MEDIAN_WINDOW_SEC = 0.45;
export const MIN_SEGMENT_TRACKING_COVERAGE = 0.3;
export const SEED_FRAME_START_MS = 500;
export const SEED_FRAME_STEP_MS = 500;
export const SEED_FRAME_END_MS = 5000;

export function samplesForDuration(
  durationSec: number,
  fps: number = ANALYSIS_FRAME_RATE
): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  if (!Number.isFinite(fps) || fps <= 0) return 0;
  return Math.max(1, Math.ceil(durationSec * fps));
}

export function oddWindowSamples(
  durationSec: number,
  fps: number = ANALYSIS_FRAME_RATE
): number {
  const rounded = Math.max(1, Math.round(durationSec * fps));
  return rounded % 2 === 0 ? rounded + 1 : rounded;
}

export function completeSegmentCount(
  durationMs: number,
  maxDurationSec: number = MAX_ANALYZED_DURATION_SEC
): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  const cappedDurationSec = Math.min(durationMs / 1000, maxDurationSec);
  if (cappedDurationSec < MEASUREMENT_SEGMENT_SEC) return 0;
  return (
    1 +
    Math.floor(
      (cappedDurationSec - MEASUREMENT_SEGMENT_SEC) / MEASUREMENT_CYCLE_SEC
    )
  );
}

/**
 * Number of 20 FPS analysis samples that can contribute to the scheduled
 * measurements. Once at least one full segment exists, footage after the end
 * of the last complete segment is intentionally excluded.
 */
export function analysisFrameLimitForRecording(
  durationMs: number,
  fps: number = ANALYSIS_FRAME_RATE,
  maxDurationSec: number = MAX_ANALYZED_DURATION_SEC
): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : ANALYSIS_FRAME_RATE;
  const safeMaxDurationSec =
    Number.isFinite(maxDurationSec) && maxDurationSec > 0
      ? maxDurationSec
      : MAX_ANALYZED_DURATION_SEC;
  const cappedDurationSec = Math.min(durationMs / 1000, safeMaxDurationSec);
  const segmentCount = completeSegmentCount(durationMs, safeMaxDurationSec);
  const analysisEndSec =
    segmentCount > 0
      ? measurementTimeBounds(segmentCount - 1).endSec
      : cappedDurationSec;
  return Math.min(
    samplesForDuration(safeMaxDurationSec, safeFps),
    samplesForDuration(analysisEndSec, safeFps)
  );
}

export type MeasurementSchedulePhase = {
  kind: "measurement" | "movement";
  measurementIndex: number;
  secondsRemaining: number;
};

/**
 * Returns the active recording phase. The first measurement starts at t=0;
 * there is deliberately no settling interval.
 */
export function measurementScheduleAt(
  elapsedSec: number
): MeasurementSchedulePhase {
  const safeElapsedSec =
    Number.isFinite(elapsedSec) && elapsedSec > 0 ? elapsedSec : 0;
  const measurementIndex = Math.floor(
    safeElapsedSec / MEASUREMENT_CYCLE_SEC
  );
  const cycleOffsetSec =
    safeElapsedSec - measurementIndex * MEASUREMENT_CYCLE_SEC;
  const isMeasurement = cycleOffsetSec < MEASUREMENT_SEGMENT_SEC;
  const phaseEndSec = isMeasurement
    ? MEASUREMENT_SEGMENT_SEC
    : MEASUREMENT_CYCLE_SEC;

  return {
    kind: isMeasurement ? "measurement" : "movement",
    measurementIndex,
    secondsRemaining: Math.max(1, Math.ceil(phaseEndSec - cycleOffsetSec)),
  };
}

/** Frame bounds are [startFrame, endFrame), excluding the movement interval. */
export function measurementFrameBounds(
  measurementIndex: number,
  fps: number = ANALYSIS_FRAME_RATE
): { startFrame: number; endFrame: number } {
  const safeIndex =
    Number.isFinite(measurementIndex) && measurementIndex > 0
      ? Math.floor(measurementIndex)
      : 0;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : ANALYSIS_FRAME_RATE;
  const startFrame = Math.round(
    safeIndex * MEASUREMENT_CYCLE_SEC * safeFps
  );
  return {
    startFrame,
    endFrame: startFrame + Math.round(MEASUREMENT_SEGMENT_SEC * safeFps),
  };
}

/** Time bounds are [startSec, endSec), excluding the movement interval. */
export function measurementTimeBounds(
  measurementIndex: number
): { startSec: number; endSec: number } {
  const safeIndex =
    Number.isFinite(measurementIndex) && measurementIndex > 0
      ? Math.floor(measurementIndex)
      : 0;
  const startSec = safeIndex * MEASUREMENT_CYCLE_SEC;
  return {
    startSec,
    endSec: startSec + MEASUREMENT_SEGMENT_SEC,
  };
}

export function seedFrameTimes(durationMs: number): number[] {
  const safeDurationMs =
    Number.isFinite(durationMs) && durationMs > 0
      ? durationMs
      : SEED_FRAME_END_MS + SEED_FRAME_STEP_MS;
  const latestMs = Math.min(
    SEED_FRAME_END_MS,
    Math.max(0, safeDurationMs - SEED_FRAME_STEP_MS)
  );
  const times: number[] = [];
  for (
    let timeMs = SEED_FRAME_START_MS;
    timeMs <= latestMs;
    timeMs += SEED_FRAME_STEP_MS
  ) {
    times.push(timeMs);
  }
  return times.length > 0 ? times : [0];
}

export function isRecordingLongEnough(durationMs: number): boolean {
  return (
    Number.isFinite(durationMs) && durationMs >= MIN_RECORDING_DURATION_MS
  );
}
