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
    expect(MAX_ANALYSIS_FRAMES).toBe(4800);
  });

  test("converts tracking thresholds from time without changing their duration", () => {
    expect(samplesForDuration(WATER_STRIP_MIN_DURATION_SEC, 20)).toBe(60);
    expect(samplesForDuration(WATER_STRIP_MIN_DURATION_SEC, 10)).toBe(30);
  });

  test("divides the recording into five-second gaps and 55-second sections", () => {
    expect(SECTION_GAP_SEC).toBe(5);
    expect(ANALYSIS_SECTION_SEC).toBe(55);
    expect(MEASUREMENT_CYCLE_SEC).toBe(60);
    expect(MAX_ANALYZED_DURATION_SEC).toBe(240);
    expect(MAX_ANALYSIS_SECTIONS).toBe(4);
    expect(MIN_RECORDING_DURATION_MS).toBe(60_000);
  });

  test("places the Circling2 anchors at 5, 65, 125 and 185 s", () => {
    expect(sectionAnchorTimesSec(MAX_ANALYSIS_SECTIONS)).toEqual([
      5, 65, 125, 185,
    ]);
    expect(sectionAnchorTimeSec(0)).toBe(5);
    expect(sectionAnchorTimeSec(3)).toBe(185);
    expect(sectionAnchorTimesSec(2)).toEqual([5, 65]);
    expect(sectionAnchorTimesSec(0)).toEqual([]);
    // Never offer more anchors than the 240 s recording can contain.
    expect(sectionAnchorTimesSec(9)).toHaveLength(MAX_ANALYSIS_SECTIONS);
  });

  test("maps each section onto its specified analysis window", () => {
    expect(measurementTimeBounds(0)).toEqual({ startSec: 5, endSec: 60 });
    expect(measurementTimeBounds(1)).toEqual({ startSec: 65, endSec: 120 });
    expect(measurementTimeBounds(2)).toEqual({ startSec: 125, endSec: 180 });
    expect(measurementTimeBounds(3)).toEqual({ startSec: 185, endSec: 240 });
    // Each window opens exactly on its own anchor frame.
    for (let index = 0; index < MAX_ANALYSIS_SECTIONS; index++) {
      expect(measurementTimeBounds(index).startSec).toBe(
        sectionAnchorTimeSec(index)
      );
    }
  });

  test("ignores a section whose analysis window was cut short", () => {
    expect(completeSegmentCount(4_999)).toBe(0);
    expect(completeSegmentCount(59_999)).toBe(0);
    expect(completeSegmentCount(60_000)).toBe(1);
    expect(completeSegmentCount(119_999)).toBe(1);
    expect(completeSegmentCount(120_000)).toBe(2);
    expect(completeSegmentCount(179_999)).toBe(2);
    expect(completeSegmentCount(180_000)).toBe(3);
    expect(completeSegmentCount(239_999)).toBe(3);
    expect(completeSegmentCount(240_000)).toBe(4);
    // The 240 s force-stop is the hard ceiling.
    expect(completeSegmentCount(600_000)).toBe(MAX_ANALYSIS_SECTIONS);
  });

  test("stops analysis at the last complete scheduled section", () => {
    expect(analysisFrameLimitForRecording(59_000, 20)).toBe(1180);
    expect(analysisFrameLimitForRecording(60_000, 20)).toBe(1200);
    expect(analysisFrameLimitForRecording(119_999, 20)).toBe(1200);
    expect(analysisFrameLimitForRecording(120_000, 20)).toBe(2400);
    expect(analysisFrameLimitForRecording(180_000, 20)).toBe(3600);
    expect(analysisFrameLimitForRecording(240_000, 20)).toBe(4800);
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
      secondsRemaining: 55,
    });
    expect(measurementScheduleAt(59)).toMatchObject({
      kind: "measurement",
      measurementIndex: 0,
      secondsRemaining: 1,
    });
    expect(measurementScheduleAt(60)).toEqual({
      kind: "movement",
      measurementIndex: 1,
      secondsRemaining: 5,
    });
    expect(measurementScheduleAt(65)).toEqual({
      kind: "measurement",
      measurementIndex: 1,
      secondsRemaining: 55,
    });
    expect(measurementScheduleAt(185)).toMatchObject({
      kind: "measurement",
      measurementIndex: 3,
    });
  });
});

