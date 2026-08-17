import {
  ANALYSIS_FRAME_RATE,
  BALL_MOVEMENT_SEC,
  MAX_ANALYSIS_FRAMES,
  MAX_ANALYZED_DURATION_SEC,
  DIAMETER_MEDIAN_WINDOW_SEC,
  MEASUREMENT_CYCLE_SEC,
  MEASUREMENT_SEGMENT_SEC,
  MIN_RECORDING_DURATION_MS,
  POSITION_MEDIAN_WINDOW_SEC,
  TRACK_LOST_TOLERANCE_SEC,
  WATER_STRIP_MIN_DURATION_SEC,
  analysisFrameLimitForRecording,
  completeSegmentCount,
  isRecordingLongEnough,
  measurementFrameBounds,
  measurementScheduleAt,
  oddWindowSamples,
  samplesForDuration,
  seedFrameTimes,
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
    expect(samplesForDuration(TRACK_LOST_TOLERANCE_SEC, 20)).toBe(10);
    expect(samplesForDuration(TRACK_LOST_TOLERANCE_SEC, 10)).toBe(5);
    expect(oddWindowSamples(POSITION_MEDIAN_WINDOW_SEC, 20)).toBe(5);
    expect(oddWindowSamples(DIAMETER_MEDIAN_WINDOW_SEC, 20)).toBe(9);
  });

  test("counts complete segments from duration instead of detections", () => {
    expect(MEASUREMENT_SEGMENT_SEC).toBe(30);
    expect(BALL_MOVEMENT_SEC).toBe(5);
    expect(MEASUREMENT_CYCLE_SEC).toBe(35);
    expect(completeSegmentCount(29_999)).toBe(0);
    expect(completeSegmentCount(30_000)).toBe(1);
    expect(completeSegmentCount(64_999)).toBe(1);
    expect(completeSegmentCount(65_000)).toBe(2);
    expect(completeSegmentCount(99_999)).toBe(2);
    expect(completeSegmentCount(100_000)).toBe(3);
    expect(completeSegmentCount(150_000)).toBe(4);
  });

  test("stops analysis at the last complete scheduled segment", () => {
    expect(analysisFrameLimitForRecording(29_000, 20)).toBe(580);
    expect(analysisFrameLimitForRecording(30_000, 20)).toBe(600);
    expect(analysisFrameLimitForRecording(64_999, 20)).toBe(600);
    expect(analysisFrameLimitForRecording(65_000, 20)).toBe(1300);
    expect(analysisFrameLimitForRecording(100_000, 20)).toBe(2000);
    expect(analysisFrameLimitForRecording(150_000, 20)).toBe(2700);
    expect(analysisFrameLimitForRecording(NaN, 20)).toBe(0);
  });

  test("starts measuring immediately and alternates with five-second moves", () => {
    expect(measurementScheduleAt(0)).toEqual({
      kind: "measurement",
      measurementIndex: 0,
      secondsRemaining: 30,
    });
    expect(measurementScheduleAt(29)).toMatchObject({
      kind: "measurement",
      measurementIndex: 0,
      secondsRemaining: 1,
    });
    expect(measurementScheduleAt(30)).toEqual({
      kind: "movement",
      measurementIndex: 0,
      secondsRemaining: 5,
    });
    expect(measurementScheduleAt(34)).toMatchObject({
      kind: "movement",
      secondsRemaining: 1,
    });
    expect(measurementScheduleAt(35)).toEqual({
      kind: "measurement",
      measurementIndex: 1,
      secondsRemaining: 30,
    });
  });

  test("returns analysis frame bounds that skip movement frames", () => {
    expect(measurementFrameBounds(0, 20)).toEqual({
      startFrame: 0,
      endFrame: 600,
    });
    expect(measurementFrameBounds(1, 20)).toEqual({
      startFrame: 700,
      endFrame: 1300,
    });
  });

  test("offers ten selectable seed frames through the first five seconds", () => {
    expect(seedFrameTimes(20_000)).toEqual([
      500,
      1000,
      1500,
      2000,
      2500,
      3000,
      3500,
      4000,
      4500,
      5000,
    ]);
    expect(seedFrameTimes(700)).toEqual([0]);
  });
});
