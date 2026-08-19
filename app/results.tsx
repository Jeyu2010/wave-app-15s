import {
  ActivityIndicator,
  View,
  Text,
  ScrollView,
  StyleSheet,
  Pressable,
} from "react-native";
import { useEffect, useState, type ReactNode } from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import Svg, { Circle, Polyline, Rect } from "react-native-svg";
import { fmtInt, fmtNum } from "../src/i18n/format";
import { computeDepth } from "../lib/depthSolver";
import { fitTrackToPlot } from "../lib/trackPlot";
import {
  getMeasurementResult,
  loadMeasurementResult as loadPersistedMeasurementResult,
  MeasurementPointPayload,
  StoredMeasurementResult,
  validateMeasurementResult,
} from "../lib/measurementResultStore";

type MeasurementPoint = MeasurementPointPayload;

type MeasurementDebug = {
  recordingDurationSec?: number;
  analyzedDurationSec?: number;
  processingDurationSec?: number;
  trackingDurationSec?: number;
  averageFrameAnalysisMs?: number;
  maximumFrameAnalysisMs?: number;
  averageFrameReadMs?: number;
  maximumFrameReadMs?: number;
  averageVisionComputeMs?: number;
  maximumVisionComputeMs?: number;
  averageExtractionBatchMs?: number;
  maximumExtractionBatchMs?: number;
  averageFrameCleanupMs?: number;
  maximumFrameCleanupMs?: number;
  frameReadTimeoutCount?: number;
  visionTimeoutCount?: number;
  extractionTimeoutCount?: number;
  visionRecoveryAttemptCount?: number;
  visionRecoveryCount?: number;
  visionTerminationCount?: number;
  frameAnalysisInterruptedAt?: number;
  extractionFailure?: string;
  frameRate?: number;
  sourceFrameRate?: number;
  frameTimestampSource?: "native" | "synthetic";
  segmentDurationSec?: number;
  segmentCount?: number;
  extractedFrames?: number;
  analysedFrames?: number;
  gapFrames?: number;
  detectedFrames?: number;
  usedFrames?: number;
  missingFrames?: number;
  rejectedFrames?: number;
  leftoverFrames?: number;
  trackingCoverage?: number;
  averageTrackingConfidence?: number;
  physicalBallDiameter?: number;
  seedDiameterPx?: number;
  focalPx?: number;
  focalYPx?: number;
  principalPointX?: number;
  principalPointY?: number;
  focalSource?: string;
  focalSourceCode?:
    | "intrinsics"
    | "capture"
    | "device"
    | "iphone-fallback"
    | "default";
  intrinsicSampleCount?: number;
  distortionCorrected?: boolean;
  sensorTimingSource?: "capture-host-clock";
  captureLens?: string;
  captureLensType?: string;
  captureFrameRate?: number;
  focusLocked?: boolean;
  exposureLocked?: boolean;
  whiteBalanceLocked?: boolean;
  referenceDiameterPx?: number;
  referencePitchDeg?: number;
  referenceRollDeg?: number;
  acceptedFrames?: number;
  lowConfidenceRejected?: number;
  sensorSamples?: number;
  recordingZoomPercent?: number;
  recordingZoomFactor?: number;
  ballPeriod?: {
    period: number;
    confidence: number;
    cycleCount: number;
    periodUncertaintySec?: number;
    temporalCoverage?: number;
    candidates?: {
      period: number;
      confidence: number;
      cycleCount: number;
    }[];
  };
  calculationPeriod?: number;
  periodConsensus?: {
    period: number;
    spread: number;
    accepted: { source: string; period: number; strength: number }[];
    rejected: {
      source: string;
      period: number;
      reason: "harmonic" | "incompatible" | "out-of-band";
      ratio: number;
    }[];
  };
  periodBySection?: {
    section: number;
    period: number | null;
    accepted: number;
    rejected: number;
  }[];
  waterStrip?: {
    cells: number;
    periods: number[];
    channelsByCell?: { cell: string; agreeing: number; channels: string[] }[];
    confidence: number;
    samples: number;
    usableFraction?: number;
    baselineLuminance?: number;
    chromaDistance?: number;
    chromaStableFraction?: number;
  } | null;
  periodDifferenceRatio?: number;
  periodAgreementLimit?: number;
  referenceAmplitude?: number;
  referenceCleanDurationSec?: number;
  referenceTemporalCoverage?: number;
  sectionDiagnostics?: {
    section: number;
    analysed: number;
    detected: number;
    detectionRate: number;
    used: number;
    meanConfidence: number;
    coverage: number;
    driftPxPerSec: number;
    rapidOutliers: number;
    waterCells: number;
    droppedPeriods: {
      source: string;
      period: number;
      reason: "harmonic" | "incompatible" | "out-of-band";
    }[];
  }[];
  sectionScales?: {
    section: number;
    rangeM: number;
    anchorDiameterPx: number;
    metresPerPixel: number;
    amplitudePx: number;
    amplitudeCm: number;
    pitchDeg: number;
    rollDeg: number;
  }[];
  waterCellsBySection?: {
    section: number;
    cells: number;
    periods: number[];
  }[];
  circling2AnchorsSec?: number[];
  circling2Sections?: number;
  amplitudeModel?: string;
  rangeModel?: string;
  waterRoiModel?: string;
  stoppedAt?: string;
  geometryModel?: string;
  kh?: number;
  imageWidth?: number;
  imageHeight?: number;
  trackPath?: {
    x: number;
    y: number;
    d: number;
    c: number;
    f: number;
  }[];
};

const TRACK_PLOT_WIDTH = 320;
const TRACK_PLOT_HEIGHT = 200;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function DiagnosticRow({ label, value }: { label: string; value?: string }) {
  if (!value) return null;
  return (
    <View style={styles.debugRow}>
      <Text style={styles.debugLabel}>{label}</Text>
      <Text style={styles.debugValue}>{value}</Text>
    </View>
  );
}

function SectionDiagnostics({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.sectionDiagWrap}>
      <Pressable
        accessibilityRole="button"
        onPress={() => setOpen((value) => !value)}
        style={styles.sectionDiagToggle}
      >
        <Text style={styles.sectionDiagChevron}>{open ? "\u25be" : "\u25b8"}</Text>
        <Text style={styles.sectionDiagTitle}>{title}</Text>
      </Pressable>
      {open && <View>{children}</View>}
    </View>
  );
}

function SectionRow({ label, value }: { label: string; value?: string }) {
  return (
    <View style={styles.sectionRow}>
      <Text style={styles.sectionRowLabel}>{label}</Text>
      <Text style={styles.sectionRowValue}>
        {value ?? "\u2014"}
      </Text>
    </View>
  );
}

function DiagnosticSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <View style={styles.debugSection}>
      <Text style={styles.debugSectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

function MeasurementDiagnostics({
  debug,
  fallbackPeriod,
  fallbackConfidence,
}: {
  debug: MeasurementDebug;
  fallbackPeriod: number;
  fallbackConfidence: number;
}) {
  const { t } = useTranslation();
  const usedFrames = debug.usedFrames ?? debug.acceptedFrames;
  const rejectedFrames =
    debug.rejectedFrames ?? debug.lowConfidenceRejected;
  const frameParts = [
    isFiniteNumber(debug.extractedFrames)
      ? t("results.diag_frames_extracted", {
          count: fmtInt(debug.extractedFrames),
        })
      : undefined,
    isFiniteNumber(debug.analysedFrames)
      ? t("results.diag_frames_analysed", {
          count: fmtInt(debug.analysedFrames),
        })
      : undefined,
    isFiniteNumber(debug.gapFrames)
      ? t("results.diag_frames_gap", { count: fmtInt(debug.gapFrames) })
      : undefined,
    isFiniteNumber(debug.detectedFrames)
      ? t("results.diag_frames_detected", {
          count: fmtInt(debug.detectedFrames),
        })
      : undefined,
    isFiniteNumber(usedFrames)
      ? t("results.diag_frames_used", { count: fmtInt(usedFrames) })
      : undefined,
    isFiniteNumber(debug.missingFrames)
      ? t("results.diag_frames_missing", {
          count: fmtInt(debug.missingFrames),
        })
      : undefined,
    isFiniteNumber(rejectedFrames)
      ? t("results.diag_frames_rejected", {
          count: fmtInt(rejectedFrames),
        })
      : undefined,
    isFiniteNumber(debug.leftoverFrames)
      ? t("results.diag_frames_leftover", {
          count: fmtInt(debug.leftoverFrames),
        })
      : undefined,
  ].filter((part): part is string => typeof part === "string");
  const frameTimingParts = [
    isFiniteNumber(debug.averageFrameAnalysisMs) &&
    isFiniteNumber(debug.maximumFrameAnalysisMs)
      ? t("results.diag_frame_total_timing", {
          average: fmtInt(debug.averageFrameAnalysisMs),
          maximum: fmtInt(debug.maximumFrameAnalysisMs),
        })
      : undefined,
    isFiniteNumber(debug.averageFrameReadMs) &&
    isFiniteNumber(debug.maximumFrameReadMs)
      ? t("results.diag_frame_read_timing", {
          average: fmtInt(debug.averageFrameReadMs),
          maximum: fmtInt(debug.maximumFrameReadMs),
        })
      : undefined,
    isFiniteNumber(debug.averageVisionComputeMs) &&
    isFiniteNumber(debug.maximumVisionComputeMs)
      ? t("results.diag_vision_timing", {
          average: fmtInt(debug.averageVisionComputeMs),
          maximum: fmtInt(debug.maximumVisionComputeMs),
        })
      : undefined,
    isFiniteNumber(debug.averageExtractionBatchMs) &&
    isFiniteNumber(debug.maximumExtractionBatchMs)
      ? t("results.diag_extraction_timing", {
          average: fmtInt(debug.averageExtractionBatchMs),
          maximum: fmtInt(debug.maximumExtractionBatchMs),
        })
      : undefined,
    isFiniteNumber(debug.averageFrameCleanupMs) &&
    isFiniteNumber(debug.maximumFrameCleanupMs)
      ? t("results.diag_cleanup_timing", {
          average: fmtInt(debug.averageFrameCleanupMs),
          maximum: fmtInt(debug.maximumFrameCleanupMs),
        })
      : undefined,
  ].filter((part): part is string => typeof part === "string");
  const processingEventParts = [
    isPositiveFiniteNumber(debug.frameReadTimeoutCount)
      ? t("results.diag_event_frame_read_timeouts", {
          count: fmtInt(debug.frameReadTimeoutCount),
        })
      : undefined,
    isPositiveFiniteNumber(debug.visionTimeoutCount)
      ? t("results.diag_event_vision_timeouts", {
          count: fmtInt(debug.visionTimeoutCount),
        })
      : undefined,
    isPositiveFiniteNumber(debug.extractionTimeoutCount)
      ? t("results.diag_event_extraction_timeouts", {
          count: fmtInt(debug.extractionTimeoutCount),
        })
      : undefined,
    isFiniteNumber(debug.visionRecoveryCount) &&
    isPositiveFiniteNumber(debug.visionRecoveryAttemptCount)
      ? t("results.diag_event_recoveries", {
          recovered: fmtInt(debug.visionRecoveryCount),
          attempts: fmtInt(debug.visionRecoveryAttemptCount),
        })
      : undefined,
    isPositiveFiniteNumber(debug.visionTerminationCount)
      ? t("results.diag_event_terminations", {
          count: fmtInt(debug.visionTerminationCount),
        })
      : undefined,
  ].filter((part): part is string => typeof part === "string");

  const selectedPeriod = isFiniteNumber(debug.ballPeriod?.period)
    ? debug.ballPeriod.period
    : fallbackPeriod;
  const selectedConfidence = isFiniteNumber(debug.ballPeriod?.confidence)
    ? debug.ballPeriod.confidence
    : fallbackConfidence;
  const periodCandidates = debug.ballPeriod?.candidates ?? [];
  const candidateText = periodCandidates
    .slice(0, 3)
    .map((candidate, index) =>
      t("results.diag_candidate_value", {
        index: index + 1,
        period: fmtNum(candidate.period, 2),
        confidence: fmtNum(candidate.confidence * 100, 0),
        cycles: fmtInt(candidate.cycleCount),
      })
    )
    .join("\n");

  const calibrationSource = (() => {
    switch (debug.focalSourceCode) {
      case "intrinsics":
        return t("results.diag_calibration_intrinsics");
      case "capture":
        return t("results.diag_calibration_capture");
      case "device":
        return t("results.diag_calibration_device");
      case "iphone-fallback":
        return t("results.diag_calibration_iphone_fallback");
      case "default":
        return t("results.diag_calibration_default");
      default:
        return debug.focalSource;
    }
  })();
  const hasOrientation =
    debug.sensorSamples !== 0 &&
    (isFiniteNumber(debug.referencePitchDeg) ||
      isFiniteNumber(debug.referenceRollDeg));

  const hasRecording =
    isFiniteNumber(debug.recordingDurationSec) ||
    isFiniteNumber(debug.analyzedDurationSec) ||
    isFiniteNumber(debug.processingDurationSec) ||
    isFiniteNumber(debug.trackingDurationSec) ||
    isFiniteNumber(debug.frameRate) ||
    isFiniteNumber(debug.sourceFrameRate) ||
    isFiniteNumber(debug.segmentCount) ||
    frameParts.length > 0 ||
    Boolean(debug.extractionFailure);
  const hasBallTracking =
    isFiniteNumber(debug.physicalBallDiameter) ||
    isFiniteNumber(debug.seedDiameterPx) ||
    isFiniteNumber(debug.referenceDiameterPx) ||
    isFiniteNumber(debug.trackingCoverage) ||
    isFiniteNumber(debug.averageTrackingConfidence) ||
    frameTimingParts.length > 0 ||
    processingEventParts.length > 0 ||
    isFiniteNumber(debug.frameAnalysisInterruptedAt);
  const hasWavePeriod =
    isFiniteNumber(selectedPeriod) ||
    isFiniteNumber(selectedConfidence) ||
    isFiniteNumber(debug.ballPeriod?.cycleCount) ||
    isFiniteNumber(debug.calculationPeriod) ||
    candidateText.length > 0;
  const hasWaterStrip =
    debug.waterStrip !== null && debug.waterStrip !== undefined;
  const hasCamera =
    (isFiniteNumber(debug.imageWidth) && isFiniteNumber(debug.imageHeight)) ||
    isFiniteNumber(debug.recordingZoomFactor) ||
    isFiniteNumber(debug.recordingZoomPercent) ||
    isFiniteNumber(debug.focalPx) ||
    Boolean(calibrationSource) ||
    Boolean(debug.captureLens) ||
    isFiniteNumber(debug.intrinsicSampleCount) ||
    typeof debug.distortionCorrected === "boolean" ||
    Boolean(debug.sensorTimingSource) ||
    typeof debug.focusLocked === "boolean" ||
    hasOrientation ||
    isFiniteNumber(debug.sensorSamples);
  const hasPhysics =
    isFiniteNumber(debug.referenceAmplitude) ||
    isFiniteNumber(debug.referenceCleanDurationSec) ||
    isFiniteNumber(debug.kh);
  const timestampSource = debug.frameTimestampSource
    ? t(`results.diag_timestamp_${debug.frameTimestampSource}`)
    : undefined;
  const consensusAcceptedText = (debug.periodConsensus?.accepted ?? [])
    .map((estimate) =>
      t("results.diag_consensus_accepted_value", {
        source: estimate.source,
        period: fmtNum(estimate.period, 2),
        strength: fmtNum(estimate.strength * 100, 0),
      })
    )
    .join("\n");
  const consensusRejectedText = (debug.periodConsensus?.rejected ?? [])
    .map((estimate) =>
      t("results.diag_consensus_rejected_value", {
        source: estimate.source,
        period: fmtNum(estimate.period, 2),
        reason: t(`results.diag_consensus_reason_${estimate.reason}`),
        ratio: fmtNum(estimate.ratio, 2),
      })
    )
    .join("\n");
  const sensorTiming =
    debug.sensorTimingSource === "capture-host-clock"
      ? t("results.diag_sensor_timing_capture")
      : undefined;

  return (
    <View style={styles.debugCard}>
      <Text style={styles.debugTitle}>{t("results.diag_title")}</Text>

      {hasRecording && (
        <DiagnosticSection title={t("results.diag_section_recording")}>
          <DiagnosticRow
            label={t("results.diag_recording_duration")}
            value={
              isFiniteNumber(debug.recordingDurationSec)
                ? `${fmtNum(debug.recordingDurationSec, 1)} s`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_analyzed_duration")}
            value={
              isFiniteNumber(debug.analyzedDurationSec)
                ? `${fmtNum(debug.analyzedDurationSec, 1)} s`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_processing_duration")}
            value={
              isFiniteNumber(debug.processingDurationSec)
                ? `${fmtNum(debug.processingDurationSec, 1)} s`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_tracking_duration")}
            value={
              isFiniteNumber(debug.trackingDurationSec)
                ? `${fmtNum(debug.trackingDurationSec, 1)} s`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_frame_rate")}
            value={
              isFiniteNumber(debug.frameRate)
                ? `${fmtNum(debug.frameRate, 0)} fps`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_source_frame_rate")}
            value={
              isFiniteNumber(debug.sourceFrameRate)
                ? `${fmtNum(debug.sourceFrameRate, 1)} fps`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_timestamp_source")}
            value={timestampSource}
          />
          <DiagnosticRow
            label={t("results.diag_segments")}
            value={
              isFiniteNumber(debug.segmentCount)
                ? t("results.diag_segment_value", {
                    count: fmtInt(debug.segmentCount),
                    seconds: isFiniteNumber(debug.segmentDurationSec)
                      ? fmtNum(debug.segmentDurationSec, 0)
                      : "30",
                  })
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_frames")}
            value={frameParts.join(" · ")}
          />
          <DiagnosticRow
            label={t("results.diag_extraction_failure")}
            value={debug.extractionFailure}
          />
        </DiagnosticSection>
      )}

      {hasBallTracking && (
        <DiagnosticSection title={t("results.diag_section_ball_tracking")}>
          <DiagnosticRow
            label={t("results.diag_physical_diameter")}
            value={
              isFiniteNumber(debug.physicalBallDiameter)
                ? `${fmtNum(debug.physicalBallDiameter, 3)} m`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_pixel_diameter")}
            value={
              isFiniteNumber(debug.referenceDiameterPx)
                ? `${fmtNum(debug.referenceDiameterPx, 1)} px`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_seed_diameter")}
            value={
              isFiniteNumber(debug.seedDiameterPx)
                ? `${fmtNum(debug.seedDiameterPx, 1)} px`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_tracking_coverage")}
            value={
              isFiniteNumber(debug.trackingCoverage)
                ? `${fmtNum(debug.trackingCoverage * 100, 0)}%`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_average_confidence")}
            value={
              isFiniteNumber(debug.averageTrackingConfidence)
                ? `${fmtNum(debug.averageTrackingConfidence * 100, 0)}%`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_frame_timing")}
            value={frameTimingParts.join(" · ")}
          />
          <DiagnosticRow
            label={t("results.diag_processing_events")}
            value={processingEventParts.join(" · ")}
          />
          <DiagnosticRow
            label={t("results.diag_interrupted_frame")}
            value={
              isFiniteNumber(debug.frameAnalysisInterruptedAt)
                ? fmtInt(debug.frameAnalysisInterruptedAt)
                : undefined
            }
          />
        </DiagnosticSection>
      )}

      {hasWavePeriod && (
        <DiagnosticSection title={t("results.diag_section_wave_period")}>
          <DiagnosticRow
            label={t("results.diag_selected_period")}
            value={
              isFiniteNumber(selectedPeriod)
                ? `${fmtNum(selectedPeriod, 2)} s`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_period_confidence")}
            value={
              isFiniteNumber(selectedConfidence)
                ? `${fmtNum(selectedConfidence * 100, 0)}%`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_calculation_period")}
            value={
              isFiniteNumber(debug.calculationPeriod)
                ? `${fmtNum(debug.calculationPeriod, 2)} s`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_complete_cycles")}
            value={
              isFiniteNumber(debug.ballPeriod?.cycleCount)
                ? fmtInt(debug.ballPeriod.cycleCount)
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_period_uncertainty")}
            value={
              isFiniteNumber(debug.ballPeriod?.periodUncertaintySec)
                ? `±${fmtNum(debug.ballPeriod.periodUncertaintySec, 2)} s`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_consensus_accepted")}
            value={consensusAcceptedText || undefined}
          />
          <DiagnosticRow
            label={t("results.diag_consensus_rejected")}
            value={consensusRejectedText || undefined}
          />
          <DiagnosticRow
            label={t("results.diag_consensus_spread")}
            value={
              isFiniteNumber(debug.periodConsensus?.spread)
                ? `${fmtNum(debug.periodConsensus.spread * 100, 1)}%`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_alternatives")}
            value={candidateText}
          />
        </DiagnosticSection>
      )}

      {hasWaterStrip && debug.waterStrip && (
        <DiagnosticSection title={t("results.diag_section_water_strip")}>
          <DiagnosticRow
            label={t("results.diag_water_cells")}
            value={
              isFiniteNumber(debug.waterStrip.cells)
                ? fmtInt(debug.waterStrip.cells)
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_water_cell_periods")}
            value={
              debug.waterStrip.periods && debug.waterStrip.periods.length > 0
                ? debug.waterStrip.periods
                    .map((period) => `${fmtNum(period, 2)} s`)
                    .join(", ")
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_water_channels")}
            value={
              debug.waterStrip.channelsByCell &&
              debug.waterStrip.channelsByCell.length > 0
                ? debug.waterStrip.channelsByCell
                    .map(
                      (entry) =>
                        `${entry.cell}: ${entry.channels.join("/") || "—"}`
                    )
                    .join("\n")
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_strip_confidence")}
            value={`${fmtNum(debug.waterStrip.confidence * 100, 0)}%`}
          />
          <DiagnosticRow
            label={t("results.diag_strip_samples")}
            value={
              isFiniteNumber(debug.waterStrip.samples)
                ? fmtInt(debug.waterStrip.samples)
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_clean_water")}
            value={
              isFiniteNumber(debug.waterStrip.usableFraction)
                ? `${fmtNum(debug.waterStrip.usableFraction * 100, 0)}%`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_water_baseline")}
            value={
              isFiniteNumber(debug.waterStrip.baselineLuminance)
                ? fmtNum(debug.waterStrip.baselineLuminance, 0)
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_water_color_stability")}
            value={
              isFiniteNumber(debug.waterStrip.chromaStableFraction)
                ? `${fmtNum(
                    debug.waterStrip.chromaStableFraction * 100,
                    0
                  )}%`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_period_difference")}
            value={
              isFiniteNumber(debug.periodDifferenceRatio)
                ? `${fmtNum(debug.periodDifferenceRatio * 100, 1)}%`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_agreement_limit")}
            value={
              isFiniteNumber(debug.periodAgreementLimit)
                ? `${fmtNum(debug.periodAgreementLimit * 100, 0)}%`
                : undefined
            }
          />
        </DiagnosticSection>
      )}

      {hasCamera && (
        <DiagnosticSection title={t("results.diag_section_camera")}>
          <DiagnosticRow
            label={t("results.diag_resolution")}
            value={
              isFiniteNumber(debug.imageWidth) &&
              isFiniteNumber(debug.imageHeight)
                ? `${fmtInt(debug.imageWidth)} × ${fmtInt(debug.imageHeight)} px`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_capture_lens")}
            value={debug.captureLens}
          />
          <DiagnosticRow
            label={t("results.diag_capture_frame_rate")}
            value={
              isFiniteNumber(debug.captureFrameRate)
                ? `${fmtNum(debug.captureFrameRate, 1)} fps`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_capture_locks")}
            value={
              typeof debug.focusLocked === "boolean" ||
              typeof debug.exposureLocked === "boolean" ||
              typeof debug.whiteBalanceLocked === "boolean"
                ? t("results.diag_capture_locks_value", {
                    focus: debug.focusLocked
                      ? t("results.diag_yes")
                      : t("results.diag_no"),
                    exposure: debug.exposureLocked
                      ? t("results.diag_yes")
                      : t("results.diag_no"),
                    whiteBalance: debug.whiteBalanceLocked
                      ? t("results.diag_yes")
                      : t("results.diag_no"),
                  })
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_zoom")}
            value={
              isFiniteNumber(debug.recordingZoomFactor)
                ? `${fmtNum(debug.recordingZoomFactor, 2)}×`
                : isFiniteNumber(debug.recordingZoomPercent)
                ? `${fmtNum(debug.recordingZoomPercent, 0)}%`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_focal_length")}
            value={
              isFiniteNumber(debug.focalPx)
                ? isFiniteNumber(debug.focalYPx) &&
                  Math.abs(debug.focalYPx - debug.focalPx) >= 0.5
                  ? `${fmtNum(debug.focalPx, 0)} × ${fmtNum(
                      debug.focalYPx,
                      0
                    )} px`
                  : `${fmtNum(debug.focalPx, 0)} px`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_calibration")}
            value={calibrationSource}
          />
          <DiagnosticRow
            label={t("results.diag_intrinsic_samples")}
            value={
              isFiniteNumber(debug.intrinsicSampleCount)
                ? fmtInt(debug.intrinsicSampleCount)
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_distortion_correction")}
            value={
              typeof debug.distortionCorrected === "boolean"
                ? debug.distortionCorrected
                  ? t("results.diag_enabled")
                  : t("results.diag_disabled")
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_sensor_timing")}
            value={sensorTiming}
          />
          <DiagnosticRow
            label={t("results.diag_pitch")}
            value={
              hasOrientation && isFiniteNumber(debug.referencePitchDeg)
                ? `${fmtNum(debug.referencePitchDeg, 1)}°`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_roll")}
            value={
              hasOrientation && isFiniteNumber(debug.referenceRollDeg)
                ? `${fmtNum(debug.referenceRollDeg, 1)}°`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_sensor_samples")}
            value={
              isFiniteNumber(debug.sensorSamples)
                ? fmtInt(debug.sensorSamples)
                : undefined
            }
          />
        </DiagnosticSection>
      )}

      {hasPhysics && (
        <DiagnosticSection title={t("results.diag_section_physics")}>
          <DiagnosticRow
            label={t("results.diag_reference_amplitude")}
            value={
              isFiniteNumber(debug.referenceAmplitude)
                ? `${fmtNum(debug.referenceAmplitude, 3)} m`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_reference_clean_duration")}
            value={
              isFiniteNumber(debug.referenceCleanDurationSec)
                ? `${fmtNum(debug.referenceCleanDurationSec, 1)} s`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_reference_coverage")}
            value={
              isFiniteNumber(debug.referenceTemporalCoverage)
                ? `${fmtNum(debug.referenceTemporalCoverage * 100, 0)}%`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_geometry_model")}
            value={
              debug.geometryModel
                ? t("results.diag_geometry_sphere")
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_kh")}
            value={
              isFiniteNumber(debug.kh)
                ? t("results.diag_kh_value", { value: fmtNum(debug.kh, 2) })
                : undefined
            }
          />
        </DiagnosticSection>
      )}

      {debug.trackPath &&
        debug.trackPath.length >= 2 &&
        (() => {
          // One scale for both axes: the drawn shape is the real shape. The
          // view zooms to the motion, so its extent is captioned below.
          const fit = fitTrackToPlot(
            debug.trackPath,
            TRACK_PLOT_WIDTH,
            TRACK_PLOT_HEIGHT
          );
          const projected = debug.trackPath.map((point) => ({
            ...fit.project(point),
            c: point.c,
            f: point.f,
          }));
          return (
            <View style={styles.trackPlot}>
              <Text style={styles.trackTitle}>
                {t("results.diag_track_path")}
              </Text>
              <Svg
                width="100%"
                height={TRACK_PLOT_HEIGHT}
                viewBox={`0 0 ${TRACK_PLOT_WIDTH} ${TRACK_PLOT_HEIGHT}`}
              >
                <Rect
                  x="0"
                  y="0"
                  width={TRACK_PLOT_WIDTH}
                  height={TRACK_PLOT_HEIGHT}
                  rx="7"
                  fill="#08111d"
                  stroke="#20344f"
                  strokeWidth="1"
                />
                <Polyline
                  points={projected
                    .map((point) => `${point.x},${point.y}`)
                    .join(" ")}
                  fill="none"
                  stroke="#4fc3f7"
                  strokeWidth="2"
                />
                {projected.map((point, index) => (
                  <Circle
                    key={`${point.f}-${index}`}
                    cx={point.x}
                    cy={point.y}
                    r={index === 0 ? 3.5 : 2.25}
                    fill={index === 0 ? "#1D9E75" : "#ff4d57"}
                    opacity={Math.max(0.35, Math.min(1, point.c))}
                  />
                ))}
              </Svg>
              <Text style={styles.trackCaption}>
                {t("results.diag_track_span", {
                  horizontal: fmtInt(Math.round(fit.spanX)),
                  vertical: fmtInt(Math.round(fit.spanY)),
                })}
              </Text>
            </View>
          );
        })()}
    </View>
  );
}

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function loadLegacyMeasurementResult(
  params: Record<string, string | string[] | undefined>
): StoredMeasurementResult | null {
  // Compatibility with manual results and links produced by older builds.
  try {
    const pointsRaw = firstParam(params.points);
    const debugRaw = firstParam(params.debug);
    const confidenceRaw = firstParam(params.Tconf);
    return validateMeasurementResult({
      T: Number(firstParam(params.T)),
      As: Number(firstParam(params.As)),
      ...(confidenceRaw !== undefined ? { Tconf: Number(confidenceRaw) } : {}),
      points: pointsRaw ? JSON.parse(pointsRaw) : null,
      debug: debugRaw ? JSON.parse(debugRaw) : null,
    });
  } catch {
    return null;
  }
}

export default function ResultsScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const { t } = useTranslation();
  const resultId = firstParam(params.resultId);
  const cachedMeasurement = resultId
    ? getMeasurementResult(resultId)
    : null;
  const legacyMeasurement = resultId
    ? null
    : loadLegacyMeasurementResult(params);
  const [persistedMeasurement, setPersistedMeasurement] = useState<{
    id: string | null;
    value: StoredMeasurementResult | null;
  } | null>(null);

  useEffect(() => {
    if (!resultId || cachedMeasurement) return;
    let active = true;
    loadPersistedMeasurementResult(resultId).then((value) => {
      if (active) setPersistedMeasurement({ id: resultId, value });
    });
    return () => {
      active = false;
    };
  }, [cachedMeasurement, resultId]);

  const persistedForCurrentId =
    persistedMeasurement && persistedMeasurement.id === resultId
      ? persistedMeasurement.value
      : undefined;
  const measurement =
    cachedMeasurement ?? persistedForCurrentId ?? legacyMeasurement;
  const isLoading =
    Boolean(resultId) &&
    !cachedMeasurement &&
    persistedForCurrentId === undefined;

  if (isLoading) {
    return (
      <View style={styles.invalidContainer}>
        <ActivityIndicator size="large" color="#1D9E75" />
      </View>
    );
  }

  if (!measurement) {
    return (
      <View style={styles.invalidContainer}>
        <Text style={styles.invalidTitle}>{t("results.invalid_title")}</Text>
        <Text style={styles.invalidBody}>{t("results.invalid_body")}</Text>
        <Pressable onPress={() => router.back()} style={styles.newBtn}>
          <Text style={styles.newTxt}>{t("results.back")}</Text>
        </Pressable>
      </View>
    );
  }

  const T = isPositiveFiniteNumber(measurement.T)
    ? measurement.T
    : undefined;
  const As = isPositiveFiniteNumber(measurement.As)
    ? measurement.As
    : undefined;
  const Tconf = measurement.Tconf ?? NaN;
  const points: MeasurementPoint[] = measurement.points;
  const debug = (measurement.debug ?? null) as MeasurementDebug | null;
  // Compute depths. New recordings carry locked spectral components; old
  // payloads fall back to the single-period path.
  // One agreed period drives every section, so each point is a single
  // amplitude compared against the reference amplitude.
  const results = points
    .map((pt) => {
      const tForSeg = pt.period ?? T;
      if (!isPositiveFiniteNumber(tForSeg) || !isPositiveFiniteNumber(As)) {
        return {
          section: pt.section,
          distance: pt.distance,
          rangeM: pt.rangeM,
          amplitude: pt.amplitude,
          period: isPositiveFiniteNumber(tForSeg) ? tForSeg : NaN,
          depth: NaN,
        };
      }
      try {
        const depth = computeDepth(tForSeg, As, pt.amplitude);
        return {
          section: pt.section,
          distance: pt.distance,
          rangeM: pt.rangeM,
          amplitude: pt.amplitude,
          period: tForSeg,
          depth: Math.round(depth * 100) / 100,
        };
      } catch {
        return {
          section: pt.section,
          distance: pt.distance,
          rangeM: pt.rangeM,
          amplitude: pt.amplitude,
          period: tForSeg,
          depth: NaN,
        };
      }
    })
    .sort((a, b) => a.distance - b.distance);

  // Everything measured for one analysis section, gathered in one place.
  const sectionRows = results
    .map((row, index) => {
      const section = row.section ?? index + 1;
      const scale = debug?.sectionScales?.find(
        (item) => item.section === section
      );
      const water = debug?.waterCellsBySection?.find(
        (item) => item.section === section
      );
      const sectionDiag = debug?.sectionDiagnostics?.find(
        (item) => item.section === section
      );
      const anchorSec = debug?.circling2AnchorsSec?.[section - 1];
      return {
        ...row,
        section,
        anchorSec,
        scale,
        sectionDiag,
        waterPeriods: water?.periods ?? [],
        amplitudeRatio:
          As !== undefined && As > 0 ? row.amplitude / As : undefined,
      };
    })
    .sort((a, b) => a.section - b.section);
  const referenceSection = sectionRows[0]?.section;

  // Find max depth for the simple chart
  const validResults = results.filter((r) => !isNaN(r.depth));
  const confBadge =
    validResults.length > 0 && isFiniteNumber(Tconf)
      ? Tconf >= 0.7
        ? { label: t("results.conf_high"), color: "#1D9E75" }
        : Tconf >= 0.4
          ? { label: t("results.conf_med"), color: "#ef9f27" }
          : { label: t("results.conf_low"), color: "#e24b4a" }
      : null;
  const maxDepth =
    validResults.length > 0
      ? Math.max(...validResults.map((r) => r.depth))
      : 1;

  return (
    <ScrollView style={styles.container}>
      <Pressable onPress={() => router.back()} style={styles.backBtn}>
        <Text style={styles.backTxt}>{t("results.back")}</Text>
      </Pressable>

      <Text style={styles.title}>{t("results.title")}</Text>
      <View style={styles.subtitleRow}>
        <Text style={styles.subtitle}>
          {T !== undefined && As !== undefined && validResults.length > 0
            ? t("results.subtitle", { T, As, count: validResults.length })
            : t("results.diagnostic_subtitle")}
        </Text>
        {confBadge && (
          <View
            style={[
              styles.confBadge,
              { backgroundColor: confBadge.color },
            ]}
          >
            <Text style={styles.confBadgeTxt}>
              {t("results.conf_label", { level: confBadge.label })}
            </Text>
          </View>
        )}
      </View>

      {debug?.periodConsensus &&
        debug.periodConsensus.rejected.some(
          (estimate) => estimate.reason === "out-of-band"
        ) &&
        isFiniteNumber(debug.calculationPeriod) && (
          <View style={styles.periodAverageCard}>
            <Text style={styles.periodAverageTitle}>
              {t("results.band_note_title")}
            </Text>
            <Text style={styles.periodAverageText}>
              {t("results.band_note_body", {
                low: 3,
                high: 10,
                dropped: debug.periodConsensus.rejected
                  .filter((estimate) => estimate.reason === "out-of-band")
                  .map(
                    (estimate) =>
                      `${estimate.source} ${fmtNum(estimate.period, 2)} s`
                  )
                  .join(", "),
              })}
            </Text>
          </View>
        )}

      {debug?.periodConsensus &&
        debug.periodConsensus.rejected.length > 0 &&
        isFiniteNumber(debug.calculationPeriod) && (
          <View style={styles.periodAverageCard}>
            <Text style={styles.periodAverageTitle}>
              {t("results.period_consensus_title")}
            </Text>
            <Text style={styles.periodAverageText}>
              {t("results.period_consensus_body", {
                accepted: debug.periodConsensus.accepted.length,
                total:
                  debug.periodConsensus.accepted.length +
                  debug.periodConsensus.rejected.length,
                period: fmtNum(debug.calculationPeriod, 2),
                dropped: debug.periodConsensus.rejected
                  .map(
                    (estimate) =>
                      `${estimate.source} ${fmtNum(estimate.period, 2)} s (${t(
                        `results.diag_consensus_reason_${estimate.reason}`
                      )})`
                  )
                  .join(", "),
              })}
            </Text>
          </View>
        )}

      {/* Depth per section: every value the run collected, section by section. */}
      {sectionRows.map((row) => (
        <View key={row.section} style={styles.sectionCard}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>
              {t("results.section_title", { number: row.section })}
            </Text>
            {isFiniteNumber(row.anchorSec) && (
              <Text style={styles.sectionAnchor}>
                {t("results.section_anchor", {
                  seconds: fmtNum(row.anchorSec, 0),
                })}
              </Text>
            )}
            {row.section === referenceSection && (
              <View style={styles.referenceTag}>
                <Text style={styles.referenceTagTxt}>
                  {t("results.section_reference")}
                </Text>
              </View>
            )}
          </View>

          <View style={styles.depthBlock}>
            <Text style={styles.depthLabelBig}>{t("results.col_depth")}</Text>
            <Text style={styles.depthValue}>
              {isNaN(row.depth)
                ? t("results.value_unavailable")
                : t("results.summary_value_unit", {
                    value: fmtNum(row.depth, 2),
                  })}
            </Text>
          </View>

          <SectionRow
            label={t("results.section_range")}
            value={
              isFiniteNumber(row.rangeM)
                ? `${fmtNum(row.rangeM, 1)} m`
                : undefined
            }
          />
          <SectionRow
            label={t("results.section_range_shift")}
            value={`${fmtNum(row.distance, 1)} m`}
          />
          <SectionRow
            label={t("results.section_amplitude")}
            value={
              row.amplitudeRatio !== undefined
                ? t("results.section_amplitude_value", {
                    metres: fmtNum(row.amplitude, 3),
                    ratio: fmtNum(row.amplitudeRatio, 2),
                  })
                : `${fmtNum(row.amplitude, 3)} m`
            }
          />
          <SectionRow
            label={t("results.section_pixel_swing")}
            value={
              isFiniteNumber(row.scale?.amplitudePx)
                ? `${fmtNum(row.scale.amplitudePx, 1)} px`
                : undefined
            }
          />
          <SectionRow
            label={t("results.section_period")}
            value={
              isFiniteNumber(row.period) ? `${fmtNum(row.period, 2)} s` : undefined
            }
          />
          <SectionRow
            label={t("results.section_ball_pixels")}
            value={
              isFiniteNumber(row.scale?.anchorDiameterPx)
                ? `${fmtNum(row.scale.anchorDiameterPx, 1)} px`
                : undefined
            }
          />
          <SectionRow
            label={t("results.section_scale")}
            value={
              isFiniteNumber(row.scale?.metresPerPixel)
                ? t("results.section_scale_value", {
                    value: fmtNum(row.scale.metresPerPixel * 1000, 2),
                  })
                : undefined
            }
          />
          <SectionRow
            label={t("results.section_tilt")}
            value={
              isFiniteNumber(row.scale?.rollDeg) &&
              isFiniteNumber(row.scale?.pitchDeg)
                ? t("results.section_tilt_value", {
                    roll: fmtNum(row.scale.rollDeg, 0),
                    pitch: fmtNum(row.scale.pitchDeg, 0),
                  })
                : undefined
            }
          />
          <SectionRow
            label={t("results.section_water_periods")}
            value={
              row.waterPeriods.length > 0
                ? row.waterPeriods
                    .map((period) => `${fmtNum(period, 2)} s`)
                    .join(", ")
                : undefined
            }
          />

          {row.sectionDiag && (
            <SectionDiagnostics title={t("results.section_diagnostics")}>
              <SectionRow
                label={t("results.section_diag_analysed")}
                value={fmtInt(row.sectionDiag.analysed)}
              />
              <SectionRow
                label={t("results.section_diag_detected")}
                value={t("results.section_diag_detected_value", {
                  count: fmtInt(row.sectionDiag.detected),
                  percent: fmtNum(row.sectionDiag.detectionRate * 100, 0),
                })}
              />
              <SectionRow
                label={t("results.section_diag_used")}
                value={fmtInt(row.sectionDiag.used)}
              />
              <SectionRow
                label={t("results.section_diag_confidence")}
                value={fmtNum(row.sectionDiag.meanConfidence, 2)}
              />
              <SectionRow
                label={t("results.section_diag_coverage")}
                value={`${fmtNum(row.sectionDiag.coverage * 100, 0)}%`}
              />
              <SectionRow
                label={t("results.section_diag_drift")}
                value={`${fmtNum(row.sectionDiag.driftPxPerSec, 2)} px/s`}
              />
              <SectionRow
                label={t("results.section_diag_rapid")}
                value={fmtInt(row.sectionDiag.rapidOutliers)}
              />
              <SectionRow
                label={t("results.section_diag_water_cells")}
                value={fmtInt(row.sectionDiag.waterCells)}
              />
              <SectionRow
                label={t("results.section_diag_dropped")}
                value={
                  row.sectionDiag.droppedPeriods.length > 0
                    ? row.sectionDiag.droppedPeriods
                        .map(
                          (estimate) =>
                            `${estimate.source} ${fmtNum(
                              estimate.period,
                              2
                            )} s (${t(
                              `results.diag_consensus_reason_${estimate.reason}`
                            )})`
                        )
                        .join(", ")
                    : undefined
                }
              />
            </SectionDiagnostics>
          )}
        </View>
      ))}

      {/* Simple Bar Chart */}
      {validResults.length > 0 && (
        <>
          <Text style={styles.chartTitle}>{t("results.chart_title")}</Text>
          <View style={styles.chart}>
            {sectionRows
              .filter((r) => !isNaN(r.depth))
              .map((r) => {
                const barHeight = (r.depth / maxDepth) * 160;
                return (
                  <View key={r.section} style={styles.barColumn}>
                  <Text style={styles.depthLabel}>{fmtNum(r.depth, 1)}m</Text>
                  <View
                    style={[
                      styles.bar,
                      {
                        height: barHeight,
                        backgroundColor:
                          r.depth > maxDepth * 0.7
                            ? "#1a5c8a"
                            : r.depth > maxDepth * 0.3
                              ? "#4fc3f7"
                              : "#81d4fa",
                      },
                    ]}
                  />
                  <Text style={styles.distLabel}>
                    {t("results.section_short", { number: r.section })}
                  </Text>
                </View>
              );
            })}
          </View>
        </>
      )}

      {/* Summary */}
      <View style={styles.summaryRow}>
        <View style={styles.summaryCard}>
          <Text style={styles.summaryLabel}>{t("results.summary_shallowest")}</Text>
          <Text style={styles.summaryValue}>
            {validResults.length > 0
              ? t("results.summary_value_unit", {
                  value: fmtNum(Math.min(...validResults.map((r) => r.depth)), 2),
                })
              : t("results.summary_none")}
          </Text>
        </View>
        <View style={styles.summaryCard}>
          <Text style={styles.summaryLabel}>{t("results.summary_deepest")}</Text>
          <Text style={styles.summaryValue}>
            {validResults.length > 0
              ? t("results.summary_value_unit", { value: fmtNum(maxDepth, 2) })
              : t("results.summary_none")}
          </Text>
        </View>
      </View>

      {debug && (
        <MeasurementDiagnostics
          debug={debug}
          fallbackPeriod={T ?? NaN}
          fallbackConfidence={Tconf}
        />
      )}

      <Pressable onPress={() => router.back()} style={styles.newBtn}>
        <Text style={styles.newTxt}>{t("results.new_measurement")}</Text>
      </Pressable>

      <View style={{ height: 60 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  invalidContainer: {
    flex: 1,
    backgroundColor: "#0a0e17",
    padding: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  invalidTitle: {
    color: "#e8f0fe",
    fontSize: 22,
    fontWeight: "700",
    textAlign: "center",
    marginBottom: 10,
  },
  invalidBody: {
    color: "#8ca0bd",
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
    marginBottom: 24,
  },
  container: {
    flex: 1,
    backgroundColor: "#0a0e17",
    padding: 20,
    paddingTop: 60,
  },
  backBtn: {
    marginBottom: 16,
  },
  backTxt: {
    color: "#4fc3f7",
    fontSize: 14,
    fontWeight: "500",
  },
  title: {
    fontSize: 28,
    fontWeight: "700",
    color: "#e8f0fe",
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 14,
    color: "#7a8ba3",
    flex: 1,
  },
  subtitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginBottom: 24,
  },
  confBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 10,
  },
  confBadgeTxt: {
    color: "#fff",
    fontSize: 11,
    fontWeight: "700",
  },
  periodAverageCard: {
    backgroundColor: "rgba(79,195,247,0.1)",
    borderColor: "rgba(79,195,247,0.45)",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    marginBottom: 18,
  },
  periodAverageTitle: {
    color: "#81d4fa",
    fontSize: 14,
    fontWeight: "700",
    marginBottom: 4,
  },
  periodAverageText: {
    color: "#b7cfdf",
    fontSize: 13,
    lineHeight: 18,
  },
  debugCard: {
    backgroundColor: "#0e1825",
    borderColor: "#1e2d42",
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    marginBottom: 18,
  },
  debugTitle: {
    color: "#c8d6e5",
    fontSize: 12,
    fontWeight: "700",
    marginBottom: 1,
  },
  debugSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "#26364b",
    marginTop: 7,
    paddingTop: 6,
  },
  debugSectionTitle: {
    color: "#aebed0",
    fontSize: 11,
    fontWeight: "700",
    marginBottom: 3,
  },
  debugRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "flex-start",
    paddingVertical: 1,
  },
  debugLabel: {
    color: "#667a94",
    fontSize: 11,
    lineHeight: 15,
    flexBasis: "40%",
    flexGrow: 0,
    flexShrink: 1,
    paddingRight: 8,
  },
  debugValue: {
    color: "#7a8ba3",
    fontSize: 11,
    lineHeight: 15,
    flexBasis: "60%",
    flexGrow: 1,
    flexShrink: 1,
  },
  trackPlot: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "#26364b",
    marginTop: 7,
    paddingTop: 7,
  },
  trackCaption: {
    color: "#5a7a9a",
    fontSize: 11,
    marginTop: 6,
    textAlign: "center",
    fontVariant: ["tabular-nums"],
  },
  trackTitle: {
    color: "#c8d6e5",
    fontSize: 11,
    fontWeight: "700",
    marginBottom: 5,
  },
  sectionCard: {
    marginHorizontal: 16,
    marginBottom: 12,
    backgroundColor: "#0e1825",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 12,
    padding: 14,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginBottom: 10,
  },
  sectionTitle: {
    color: "#e8f0fe",
    fontSize: 16,
    fontWeight: "700",
  },
  sectionAnchor: {
    color: "#5a7a9a",
    fontSize: 12,
    flex: 1,
    fontVariant: ["tabular-nums"],
  },
  referenceTag: {
    backgroundColor: "#14324a",
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  referenceTagTxt: {
    color: "#8ed8ff",
    fontSize: 10,
    fontWeight: "700",
  },
  depthBlock: {
    flexDirection: "row",
    alignItems: "flex-end",
    justifyContent: "space-between",
    paddingBottom: 12,
    marginBottom: 8,
    borderBottomWidth: 1,
    borderBottomColor: "#1e2d42",
  },
  depthLabelBig: {
    color: "#8ca0bd",
    fontSize: 13,
    fontWeight: "600",
  },
  depthValue: {
    color: "#4fc3f7",
    fontSize: 30,
    fontWeight: "800",
    fontVariant: ["tabular-nums"],
  },
  sectionDiagWrap: {
    marginTop: 10,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: "#1e2d42",
  },
  sectionDiagToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 2,
  },
  sectionDiagChevron: {
    color: "#4fc3f7",
    fontSize: 12,
  },
  sectionDiagTitle: {
    color: "#8ca0bd",
    fontSize: 12,
    fontWeight: "700",
  },
  sectionRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 12,
    paddingVertical: 3,
  },
  sectionRowLabel: {
    color: "#7a8ba3",
    fontSize: 12,
  },
  sectionRowValue: {
    color: "#c8d6e5",
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 1,
    textAlign: "right",
    fontVariant: ["tabular-nums"],
  },
  chartTitle: {
    fontSize: 16,
    fontWeight: "600",
    color: "#c8d6e5",
    marginBottom: 4,
  },
  hint: {
    fontSize: 12,
    color: "#5a7a9a",
    marginBottom: 16,
  },
  chart: {
    flexDirection: "row",
    alignItems: "flex-end",
    justifyContent: "space-around",
    backgroundColor: "#111e2e",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#1e2d42",
    padding: 16,
    paddingTop: 24,
    height: 240,
    marginBottom: 24,
  },
  barColumn: {
    alignItems: "center",
    flex: 1,
  },
  depthLabel: {
    fontSize: 10,
    color: "#7a8ba3",
    marginBottom: 4,
  },
  bar: {
    width: 28,
    borderRadius: 4,
    minHeight: 4,
  },
  distLabel: {
    fontSize: 10,
    color: "#5a7a9a",
    marginTop: 6,
  },
  summaryRow: {
    flexDirection: "row",
    gap: 12,
    marginBottom: 20,
  },
  summaryCard: {
    flex: 1,
    backgroundColor: "#111e2e",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#1e2d42",
    padding: 14,
  },
  summaryLabel: {
    fontSize: 12,
    color: "#5a7a9a",
    marginBottom: 4,
  },
  summaryValue: {
    fontSize: 20,
    fontWeight: "700",
    color: "#e8f0fe",
  },
  newBtn: {
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 10,
    padding: 14,
    alignItems: "center",
  },
  newTxt: {
    color: "#4fc3f7",
    fontSize: 14,
    fontWeight: "500",
  },
});
