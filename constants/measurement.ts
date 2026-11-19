/**
 * Recording schedule.
 *
 * Every cycle is an anchor/gap period followed by an analysis section. The gap
 * comes first, so the recording reads:
 *
 *   0–5 gap | 5–60 analysis | 60–65 gap | 65–120 analysis |
 *   120–125 gap | 125–180 analysis | 180–185 gap | 185–240 analysis
 *
 * The frame at the end of each gap (5, 65, 125, 185 s) is that section's
 * Circling2 anchor. Recording force-stops at 240 s, which is exactly four
 * complete sections. 55 s holds over four cycles of even a 12 s swell.
 */
export const SECTION_GAP_SEC = 5;
export const ANALYSIS_SECTION_SEC = 55;
export const MEASUREMENT_CYCLE_SEC = SECTION_GAP_SEC + ANALYSIS_SECTION_SEC;
/** A section is only usable once its full analysis window has been recorded. */
export const FIRST_SECTION_END_SEC = SECTION_GAP_SEC + ANALYSIS_SECTION_SEC;
export const MIN_RECORDING_DURATION_SEC = FIRST_SECTION_END_SEC;
export const MIN_RECORDING_DURATION_MS = MIN_RECORDING_DURATION_SEC * 1000;
export const ANALYSIS_FRAME_INTERVAL_MS = 50;
export const ANALYSIS_FRAME_RATE = 1000 / ANALYSIS_FRAME_INTERVAL_MS;
export const MAX_ANALYZED_DURATION_SEC = 240;
export const MAX_ANALYSIS_SECTIONS = Math.floor(
  (MAX_ANALYZED_DURATION_SEC - FIRST_SECTION_END_SEC) / MEASUREMENT_CYCLE_SEC
) + 1;
export const MAX_ANALYSIS_FRAMES =
  ANALYSIS_FRAME_RATE * MAX_ANALYZED_DURATION_SEC;

// Tracking thresholds are expressed in real time so a future FPS change
// cannot silently make detection more or less strict.
export const WATER_STRIP_MIN_DURATION_SEC = 3;
export const POSITION_MEDIAN_WINDOW_SEC = 0.25;
export const DIAMETER_MEDIAN_WINDOW_SEC = 0.45;
export const MIN_SEGMENT_TRACKING_COVERAGE = 0.3;
/**
 * Width of the water-measurement ROI as a fraction of the frame width. Shared
 * so the recording guide box and the analysis ROI cannot drift apart.
 */
export const WATER_ROI_WIDTH_RATIO = 1 / 5;

export function samplesForDuration(
  durationSec: number,
  fps: number = ANALYSIS_FRAME_RATE
): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  if (!Number.isFinite(fps) || fps <= 0) return 0;
  return Math.max(1, Math.ceil(durationSec * fps));
}

/**
 * Number of analysis sections whose full 55-second window was recorded.
 * A section that the recording cut short is ignored entirely.
 */
export function completeSegmentCount(
  durationMs: number,
  maxDurationSec: number = MAX_ANALYZED_DURATION_SEC
): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  const cappedDurationSec = Math.min(durationMs / 1000, maxDurationSec);
  if (cappedDurationSec < FIRST_SECTION_END_SEC) return 0;
  return Math.min(
    MAX_ANALYSIS_SECTIONS,
    1 +
      Math.floor(
        (cappedDurationSec - FIRST_SECTION_END_SEC) / MEASUREMENT_CYCLE_SEC
      )
  );
}

/** Circling2 anchor time for one section: 5, 65, 125, 185 s. */
export function sectionAnchorTimeSec(sectionIndex: number): number {
  const safeIndex =
    Number.isFinite(sectionIndex) && sectionIndex > 0
      ? Math.floor(sectionIndex)
      : 0;
  return SECTION_GAP_SEC + safeIndex * MEASUREMENT_CYCLE_SEC;
}

/** Anchor times for every complete section, in chronological order. */
export function sectionAnchorTimesSec(sectionCount: number): number[] {
  const safeCount =
    Number.isFinite(sectionCount) && sectionCount > 0
      ? Math.min(MAX_ANALYSIS_SECTIONS, Math.floor(sectionCount))
      : 0;
  return Array.from({ length: safeCount }, (_unused, index) =>
    sectionAnchorTimeSec(index)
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
 * Returns the active recording phase. Every cycle opens with the five-second
 * anchor/gap, so the recording begins in the "movement" phase and the first
 * analysis section does not start until t=5 s.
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
  const isGap = cycleOffsetSec < SECTION_GAP_SEC;
  const phaseEndSec = isGap ? SECTION_GAP_SEC : MEASUREMENT_CYCLE_SEC;

  return {
    kind: isGap ? "movement" : "measurement",
    measurementIndex,
    secondsRemaining: Math.max(1, Math.ceil(phaseEndSec - cycleOffsetSec)),
  };
}

/**
 * Time bounds are [startSec, endSec), excluding the anchor/gap interval.
 * startSec is also the section's Circling2 anchor time.
 */
export function measurementTimeBounds(
  measurementIndex: number
): { startSec: number; endSec: number } {
  const startSec = sectionAnchorTimeSec(measurementIndex);
  return {
    startSec,
    endSec: startSec + ANALYSIS_SECTION_SEC,
  };
}

export function isRecordingLongEnough(durationMs: number): boolean {
  return (
    Number.isFinite(durationMs) && durationMs >= MIN_RECORDING_DURATION_MS
  );
}
