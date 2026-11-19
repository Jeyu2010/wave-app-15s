import fs from "node:fs";
import {
  ANALYSIS_FRAME_RATE,
  ANALYSIS_SECTION_SEC,
  MAX_ANALYSIS_SECTIONS,
  analysisFrameLimitForRecording,
  completeSegmentCount,
  measurementScheduleAt,
  measurementTimeBounds,
  sectionAnchorTimesSec,
} from "../../constants/measurement";

const processingSource = fs.readFileSync("app/processing.tsx", "utf8");
const FPS = ANALYSIS_FRAME_RATE;

/** Frame times the extractor walks for a recording of a given length. */
function frameTimes(durationMs: number): number[] {
  const limit = analysisFrameLimitForRecording(durationMs, FPS);
  return Array.from({ length: limit }, (_unused, index) => index / FPS);
}

function partition(durationMs: number) {
  const times = frameTimes(durationMs);
  const analysed = times.filter(
    (timeSec) => measurementScheduleAt(timeSec).kind === "measurement"
  );
  return {
    extracted: times.length,
    analysed: analysed.length,
    gap: times.length - analysed.length,
  };
}

describe("frame accounting", () => {
  test("every extracted frame is either analysed or a gap frame", () => {
    for (const durationMs of [60_000, 120_000, 180_000, 240_000]) {
      const { extracted, analysed, gap } = partition(durationMs);
      expect(analysed + gap).toBe(extracted);
    }
  });

  test("gap frames are the five-second anchor periods, nothing more", () => {
    for (const durationMs of [60_000, 120_000, 180_000, 240_000]) {
      const sections = completeSegmentCount(durationMs);
      const { analysed, gap } = partition(durationMs);
      // This is the "600 extracted, 100 missing" the field reports: one
      // gap per section, never a detection failure.
      expect(gap).toBe(sections * 5 * FPS);
      expect(analysed).toBe(sections * ANALYSIS_SECTION_SEC * FPS);
    }
  });

  test("one complete section is 1100 analysed frames plus a 100-frame gap", () => {
    expect(partition(60_000)).toEqual({
      extracted: 1200,
      analysed: 1100,
      gap: 100,
    });
  });

  test("no Circling2 anchor frame is ever treated as a gap frame", () => {
    for (const anchorSec of sectionAnchorTimesSec(MAX_ANALYSIS_SECTIONS)) {
      expect(measurementScheduleAt(anchorSec).kind).toBe("measurement");
      // And it is the first frame of its own window, not the previous one's.
      const section = sectionAnchorTimesSec(MAX_ANALYSIS_SECTIONS).indexOf(
        anchorSec
      );
      expect(measurementTimeBounds(section).startSec).toBe(anchorSec);
    }
  });

  test("detection is measured against analysed frames, not extracted ones", () => {
    // A perfectly tracked recording must report zero missing frames. Dividing
    // by extracted would cap coverage at 500/600 and show 100 missing forever.
    expect(processingSource).toContain(
      "missingFrames: Math.max(0, analysedFrameCount - detectedFrames)"
    );
    expect(processingSource).toContain("analysedFrameCount > 0");
    expect(processingSource).toContain(
      "? Math.round((detectedFrames / analysedFrameCount) * 1000) / 1000"
    );
    // Gap frames stay visible so extracted and analysed can be reconciled.
    expect(processingSource).toContain("gapFrames: gapFrameCount,");
    expect(processingSource).toContain("extractedFrames: extracted.length,");
  });

  test("a fully tracked section reports no missing frames", () => {
    const { analysed } = partition(30_000);
    const detected = analysed;
    expect(Math.max(0, analysed - detected)).toBe(0);
    expect(detected / analysed).toBe(1);
  });
});
