import {
  ANALYSIS_FRAME_RATE,
  ANALYSIS_SECTION_SEC,
  MAX_ANALYSIS_FRAMES,
  MAX_ANALYSIS_SECTIONS,
  MAX_ANALYZED_DURATION_SEC,
  MEASUREMENT_CYCLE_SEC,
  MIN_RECORDING_DURATION_MS,
  SECTION_GAP_SEC,
  WATER_STRIP_MIN_DURATION_SEC,
  analysisFrameLimitForRecording,
  completeSegmentCount,
  isRecordingLongEnough,
  measurementScheduleAt,
  measurementTimeBounds,
  samplesForDuration,
  sectionAnchorTimeSec,
  sectionAnchorTimesSec,
} from "../../constants/measurement";

describe("recording validation", () => {
  test("rejects recordings shorter than one complete measurement segment", () => {
    expect(isRecordingLongEnough(MIN_RECORDING_DURATION_MS - 1)).toBe(false);
  });

  test("accepts the exact minimum-duration boundary", () => {
    expect(isRecordingLongEnough(MIN_RECORDING_DURATION_MS)).toBe(true);
  });

  test("rejects invalid durations", () => {
    expect(isRecordingLongEnough(NaN)).toBe(false);
    expect(isRecordingLongEnough(Infinity)).toBe(false);
  });

  test("uses twenty analysis samples per second for the full duration cap", () => {
    expect(ANALYSIS_FRAME_RATE).toBe(20);
    expect(MAX_ANALYSIS_FRAMES).toBe(ANALYSIS_FRAME_RATE * MAX_ANALYZED_DURATION_SEC);
    expect(MAX_ANALYSIS_FRAMES).toBe(3000);
  });

  test("converts tracking thresholds from time without changing their duration", () => {
    expect(samplesForDuration(WATER_STRIP_MIN_DURATION_SEC, 20)).toBe(60);
    expect(samplesForDuration(WATER_STRIP_MIN_DURATION_SEC, 10)).toBe(30);
  });

  test("divides the recording into five-second gaps and 25-second sections", () => {
    expect(SECTION_GAP_SEC).toBe(5);
    expect(ANALYSIS_SECTION_SEC).toBe(25);
    expect(MEASUREMENT_CYCLE_SEC).toBe(30);
    expect(MAX_ANALYSIS_SECTIONS).toBe(5);
    expect(MIN_RECORDING_DURATION_MS).toBe(30_000);
  });

  test("places the Circling2 anchors at 5, 35, 65, 95 and 125 s", () => {
    expect(sectionAnchorTimesSec(MAX_ANALYSIS_SECTIONS)).toEqual([
      5, 35, 65, 95, 125,
    ]);
    expect(sectionAnchorTimeSec(0)).toBe(5);
    expect(sectionAnchorTimeSec(4)).toBe(125);
    expect(sectionAnchorTimesSec(2)).toEqual([5, 35]);
    expect(sectionAnchorTimesSec(0)).toEqual([]);
    // Never offer more anchors than the 150 s recording can contain.
    expect(sectionAnchorTimesSec(9)).toHaveLength(MAX_ANALYSIS_SECTIONS);
  });

  test("maps each section onto its specified analysis window", () => {
    expect(measurementTimeBounds(0)).toEqual({ startSec: 5, endSec: 30 });
    expect(measurementTimeBounds(1)).toEqual({ startSec: 35, endSec: 60 });
    expect(measurementTimeBounds(2)).toEqual({ startSec: 65, endSec: 90 });
    expect(measurementTimeBounds(3)).toEqual({ startSec: 95, endSec: 120 });
    expect(measurementTimeBounds(4)).toEqual({ startSec: 125, endSec: 150 });
    // Each window opens exactly on its own anchor frame.
    for (let index = 0; index < MAX_ANALYSIS_SECTIONS; index++) {
      expect(measurementTimeBounds(index).startSec).toBe(
        sectionAnchorTimeSec(index)
      );
    }
  });

  test("ignores a section whose analysis window was cut short", () => {
    expect(completeSegmentCount(4_999)).toBe(0);
    expect(completeSegmentCount(29_999)).toBe(0);
    expect(completeSegmentCount(30_000)).toBe(1);
    expect(completeSegmentCount(59_999)).toBe(1);
    expect(completeSegmentCount(60_000)).toBe(2);
    expect(completeSegmentCount(89_999)).toBe(2);
    expect(completeSegmentCount(90_000)).toBe(3);
    expect(completeSegmentCount(120_000)).toBe(4);
    expect(completeSegmentCount(149_999)).toBe(4);
    expect(completeSegmentCount(150_000)).toBe(5);
    // The 150 s force-stop is the hard ceiling.
    expect(completeSegmentCount(600_000)).toBe(MAX_ANALYSIS_SECTIONS);
  });

  test("stops analysis at the last complete scheduled section", () => {
    expect(analysisFrameLimitForRecording(29_000, 20)).toBe(580);
    expect(analysisFrameLimitForRecording(30_000, 20)).toBe(600);
    expect(analysisFrameLimitForRecording(59_999, 20)).toBe(600);
    expect(analysisFrameLimitForRecording(60_000, 20)).toBe(1200);
    expect(analysisFrameLimitForRecording(90_000, 20)).toBe(1800);
    expect(analysisFrameLimitForRecording(150_000, 20)).toBe(3000);
    expect(analysisFrameLimitForRecording(NaN, 20)).toBe(0);
  });

  test("opens with the anchor gap before the first analysis section", () => {
    expect(measurementScheduleAt(0)).toEqual({
      kind: "movement",
      measurementIndex: 0,
      secondsRemaining: 5,
    });
    expect(measurementScheduleAt(4)).toMatchObject({
      kind: "movement",
      measurementIndex: 0,
      secondsRemaining: 1,
    });
    expect(measurementScheduleAt(5)).toEqual({
      kind: "measurement",
      measurementIndex: 0,
      secondsRemaining: 25,
    });
    expect(measurementScheduleAt(29)).toMatchObject({
      kind: "measurement",
      measurementIndex: 0,
      secondsRemaining: 1,
    });
    expect(measurementScheduleAt(30)).toEqual({
      kind: "movement",
      measurementIndex: 1,
      secondsRemaining: 5,
    });
    expect(measurementScheduleAt(35)).toEqual({
      kind: "measurement",
      measurementIndex: 1,
      secondsRemaining: 25,
    });
    expect(measurementScheduleAt(125)).toMatchObject({
      kind: "measurement",
      measurementIndex: 4,
    });
  });
});

