import fs from "node:fs";

const processingSource = fs.readFileSync("app/processing.tsx", "utf8");
const resultsSource = fs.readFileSync("app/results.tsx", "utf8");

describe("measurement diagnostics construction", () => {
  test("partial and full results inherit common performance diagnostics", () => {
    const commonStart = processingSource.indexOf(
      "const commonDiagnosticDebug = ("
    );
    const commonEnd = processingSource.indexOf(
      "const finishWithAvailableResults",
      commonStart
    );
    const resultStart = processingSource.indexOf(
      "const resultSpecificDebug = {"
    );
    const composeAt = processingSource.indexOf(
      "const debug = commonDiagnosticDebug(resultSpecificDebug);",
      resultStart
    );

    expect(commonStart).toBeGreaterThanOrEqual(0);
    expect(commonEnd).toBeGreaterThan(commonStart);
    expect(resultStart).toBeGreaterThan(commonEnd);
    expect(composeAt).toBeGreaterThan(resultStart);

    const commonBlock = processingSource.slice(commonStart, commonEnd);
    expect(commonBlock).toContain("processingDurationSec:");
    expect(commonBlock).toContain("trackingDurationSec:");
    expect(commonBlock).toContain("averageFrameAnalysisMs:");
    expect(commonBlock).toContain("visionRecoveryCount,");
    expect(commonBlock.lastIndexOf("...extra")).toBeGreaterThan(
      commonBlock.indexOf("usedFrames: tracking.frames.length")
    );

    const resultBlock = processingSource.slice(resultStart, composeAt);
    expect(resultBlock).toContain("usedFrames,");
    expect(resultBlock).toContain("missingFrames,");
    expect(resultBlock).toContain("rejectedFrames,");
    expect(resultBlock).toContain("leftoverFrames,");
  });

  test("per-section values are joined by section number, not by position", () => {
    // Points are sorted for display, so a positional join would silently
    // pair a section's depth with another section's range and tilt.
    expect(processingSource).toContain("section: s.measurementIndex + 1,");
    expect(processingSource).toContain("section: segment.measurementIndex + 1,");
    expect(resultsSource).toContain("(item) => item.section === section");
    expect(resultsSource).toContain(".sort((a, b) => a.section - b.section)");
  });

  test("the results page reports every value collected per section", () => {
    for (const key of [
      "results.section_range",
      "results.section_amplitude",
      "results.section_pixel_swing",
      "results.section_period",
      "results.section_ball_pixels",
      "results.section_scale",
      "results.section_tilt",
      "results.section_water_periods",
    ]) {
      expect(resultsSource).toContain(key);
    }
  });

  test("no warning or status machinery survives in the payload", () => {
    expect(processingSource).not.toContain("addQualityIssue");
    expect(processingSource).not.toContain("analysisStatus");
    expect(processingSource).not.toContain("qualityIssues");
    expect(resultsSource).not.toContain("qualityIssues");
    expect(resultsSource).not.toContain("analysisStatus");
    // Analysis that stops short still records where it stopped, as data.
    expect(processingSource).toContain("stoppedAt:");
  });

  test("new payloads omit obsolete aliases while legacy results remain readable", () => {
    expect(processingSource).not.toContain("acceptedFrames: usedFrames");
    expect(processingSource).not.toContain("lowConfidenceRejected:");
    expect(processingSource).not.toContain("usedAveragePeriod: false");
    expect(processingSource).not.toContain("focalSource: focalSourceLabel");

    expect(resultsSource).toContain(
      "debug.usedFrames ?? debug.acceptedFrames"
    );
    expect(resultsSource).toContain(
      "debug.rejectedFrames ?? debug.lowConfidenceRejected"
    );
    expect(resultsSource).toContain("return debug.focalSource;");
  });

  test("frame production is bounded by the last usable scheduled segment", () => {
    expect(processingSource).toContain("analysisFrameLimitForRecording(");
    expect(processingSource).toContain(
      "frame.frameIndex >= effectiveMaxFrames"
    );
    expect(processingSource).toContain(
      "extracted.length >= effectiveMaxFrames"
    );
  });
});
