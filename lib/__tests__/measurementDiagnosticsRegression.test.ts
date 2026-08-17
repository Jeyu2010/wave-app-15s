import fs from "node:fs";

const processingSource = fs.readFileSync("app/processing.tsx", "utf8");
const resultsSource = fs.readFileSync("app/results.tsx", "utf8");

describe("measurement diagnostics construction", () => {
  test("complete and low-quality results inherit common performance diagnostics", () => {
    const commonStart = processingSource.indexOf(
      "const commonDiagnosticDebug = ("
    );
    const commonEnd = processingSource.indexOf(
      "const finishDiagnosticOnly",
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
    expect(processingSource).toContain("debug: resultSpecificDebug,");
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
    expect(resultsSource).toContain("debug?.usedAveragePeriod === true");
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
