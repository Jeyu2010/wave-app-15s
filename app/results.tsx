import { View, Text, ScrollView, StyleSheet, Pressable } from "react-native";
import type { ReactNode } from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import Svg, { Circle, Polyline, Rect } from "react-native-svg";
import { fmtInt, fmtNum } from "../src/i18n/format";
import { computeDepth } from "../lib/depthSolver";

type PointComponent = {
  period: number;
  amplitude: number;
  refAmplitude?: number;
  weight?: number;
  confidence?: number;
};

type MeasurementPoint = {
  distance: number;
  amplitude: number;
  period?: number;
  periodConf?: number;
  components?: PointComponent[];
};

type MeasurementDebug = {
  recordingDurationSec?: number;
  analyzedDurationSec?: number;
  frameRate?: number;
  segmentDurationSec?: number;
  segmentCount?: number;
  extractedFrames?: number;
  detectedFrames?: number;
  usedFrames?: number;
  missingFrames?: number;
  rejectedFrames?: number;
  leftoverFrames?: number;
  trackingCoverage?: number;
  averageTrackingConfidence?: number;
  physicalBallDiameter?: number;
  focalPx?: number;
  focalSource?: string;
  focalSourceCode?: "device" | "iphone-fallback" | "default";
  referenceDiameterPx?: number;
  referencePitchDeg?: number;
  referenceRollDeg?: number;
  acceptedFrames?: number;
  lowConfidenceRejected?: number;
  sensorSamples?: number;
  recordingZoomPercent?: number;
  ballPeriod?: {
    period: number;
    confidence: number;
    cycleCount: number;
    candidates?: {
      period: number;
      confidence: number;
      cycleCount: number;
    }[];
  };
  waterStrip?: {
    angleDeg: number;
    period: number;
    confidence: number;
    cycleCount?: number;
    samples: number;
    usableFraction?: number;
  } | null;
  periodDifferenceRatio?: number;
  periodAgreementLimit?: number;
  referenceAmplitude?: number;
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
const TRACK_PLOT_HEIGHT = 128;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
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
    isFiniteNumber(debug.frameRate) ||
    isFiniteNumber(debug.segmentCount) ||
    frameParts.length > 0;
  const hasBallTracking =
    isFiniteNumber(debug.physicalBallDiameter) ||
    isFiniteNumber(debug.referenceDiameterPx) ||
    isFiniteNumber(debug.trackingCoverage) ||
    isFiniteNumber(debug.averageTrackingConfidence);
  const hasWavePeriod =
    isFiniteNumber(selectedPeriod) ||
    isFiniteNumber(selectedConfidence) ||
    isFiniteNumber(debug.ballPeriod?.cycleCount) ||
    candidateText.length > 0;
  const hasWaterStrip =
    debug.waterStrip !== null && debug.waterStrip !== undefined;
  const hasCamera =
    (isFiniteNumber(debug.imageWidth) && isFiniteNumber(debug.imageHeight)) ||
    isFiniteNumber(debug.recordingZoomPercent) ||
    isFiniteNumber(debug.focalPx) ||
    Boolean(calibrationSource) ||
    hasOrientation ||
    isFiniteNumber(debug.sensorSamples);
  const hasPhysics =
    isFiniteNumber(debug.referenceAmplitude) ||
    isFiniteNumber(debug.segmentDurationSec) ||
    isFiniteNumber(debug.kh);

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
            label={t("results.diag_frame_rate")}
            value={
              isFiniteNumber(debug.frameRate)
                ? `${fmtNum(debug.frameRate, 0)} fps`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_segments")}
            value={
              isFiniteNumber(debug.segmentCount)
                ? t("results.diag_segment_value", {
                    count: fmtInt(debug.segmentCount),
                    seconds: isFiniteNumber(debug.segmentDurationSec)
                      ? fmtNum(debug.segmentDurationSec, 0)
                      : "20",
                  })
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_frames")}
            value={frameParts.join(" · ")}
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
            label={t("results.diag_complete_cycles")}
            value={
              isFiniteNumber(debug.ballPeriod?.cycleCount)
                ? fmtInt(debug.ballPeriod.cycleCount)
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
            label={t("results.diag_strip_angle")}
            value={`${fmtNum(debug.waterStrip.angleDeg, 0)}°`}
          />
          <DiagnosticRow
            label={t("results.diag_strip_period")}
            value={`${fmtNum(debug.waterStrip.period, 2)} s`}
          />
          <DiagnosticRow
            label={t("results.diag_strip_confidence")}
            value={`${fmtNum(debug.waterStrip.confidence * 100, 0)}%`}
          />
          <DiagnosticRow
            label={t("results.diag_strip_cycles")}
            value={
              isFiniteNumber(debug.waterStrip.cycleCount)
                ? fmtInt(debug.waterStrip.cycleCount)
                : undefined
            }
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
            label={t("results.diag_zoom")}
            value={
              isFiniteNumber(debug.recordingZoomPercent)
                ? `${fmtNum(debug.recordingZoomPercent, 0)}%`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_focal_length")}
            value={
              isFiniteNumber(debug.focalPx)
                ? `${fmtNum(debug.focalPx, 0)} px`
                : undefined
            }
          />
          <DiagnosticRow
            label={t("results.diag_calibration")}
            value={calibrationSource}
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
            label={t("results.diag_segment_duration")}
            value={
              isFiniteNumber(debug.segmentDurationSec)
                ? `${fmtNum(debug.segmentDurationSec, 0)} s`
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
        isFiniteNumber(debug.imageWidth) &&
        debug.imageWidth > 0 &&
        isFiniteNumber(debug.imageHeight) &&
        debug.imageHeight > 0 && (
          <View style={styles.trackPlot}>
            <Text style={styles.trackTitle}>{t("results.diag_track_path")}</Text>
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
                points={debug.trackPath
                  .map(
                    (point) =>
                      `${(point.x / debug.imageWidth!) * TRACK_PLOT_WIDTH},${
                        (point.y / debug.imageHeight!) * TRACK_PLOT_HEIGHT
                      }`
                  )
                  .join(" ")}
                fill="none"
                stroke="#4fc3f7"
                strokeWidth="2"
              />
              {debug.trackPath.map((point, index) => (
                <Circle
                  key={`${point.f}-${index}`}
                  cx={(point.x / debug.imageWidth!) * TRACK_PLOT_WIDTH}
                  cy={(point.y / debug.imageHeight!) * TRACK_PLOT_HEIGHT}
                  r={index === 0 ? 3.5 : 2.25}
                  fill={index === 0 ? "#1D9E75" : "#ff4d57"}
                  opacity={Math.max(0.35, Math.min(1, point.c))}
                />
              ))}
            </Svg>
          </View>
        )}
    </View>
  );
}

function weightedMedian(
  items: { value: number; weight: number }[]
): number {
  const sorted = [...items].sort((a, b) => a.value - b.value);
  const totalWeight = sorted.reduce((sum, item) => sum + item.weight, 0);
  let running = 0;
  for (const item of sorted) {
    running += item.weight;
    if (running >= totalWeight / 2) return item.value;
  }
  return sorted[sorted.length - 1]?.value ?? NaN;
}

export default function ResultsScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const { t } = useTranslation();

  const T = parseFloat(params.T as string);
  const As = parseFloat(params.As as string);
  const TconfRaw = params.Tconf as string | undefined;
  const Tconf =
    TconfRaw !== undefined ? parseFloat(TconfRaw) : NaN;
  const points: MeasurementPoint[] = JSON.parse(params.points as string);
  let debug: MeasurementDebug | null = null;
  try {
    debug =
      typeof params.debug === "string"
        ? JSON.parse(params.debug)
        : null;
  } catch {
    debug = null;
  }

  const confBadge = !isNaN(Tconf)
    ? Tconf >= 0.7
      ? { label: t("results.conf_high"), color: "#1D9E75" }
      : Tconf >= 0.4
      ? { label: t("results.conf_med"),  color: "#ef9f27" }
      : { label: t("results.conf_low"),  color: "#e24b4a" }
    : null;

  // Compute depths. New recordings carry locked spectral components; old
  // payloads fall back to the single-period path.
  const results = points
    .map((pt) => {
      const componentDepths = (pt.components ?? [])
        .map((component) => {
          try {
            const depth = computeDepth(
              component.period,
              component.refAmplitude ?? As,
              component.amplitude
            );
            return {
              depth,
              period: component.period,
              weight: Math.max(0.001, component.weight ?? 1),
            };
          } catch {
            return null;
          }
        })
        .filter(
          (
            item
          ): item is { depth: number; period: number; weight: number } =>
            item !== null && isFinite(item.depth)
        );

      if (componentDepths.length > 0) {
        const depth = weightedMedian(
          componentDepths.map((item) => ({
            value: item.depth,
            weight: item.weight,
          }))
        );
        const minDepth = Math.min(...componentDepths.map((item) => item.depth));
        const maxDepth = Math.max(...componentDepths.map((item) => item.depth));
        const disagreement =
          componentDepths.length > 1 && depth > 0
            ? (maxDepth - minDepth) / depth
            : 0;
        return {
          distance: pt.distance,
          amplitude: pt.amplitude,
          period: pt.period ?? componentDepths[0].period,
          depth: Math.round(depth * 100) / 100,
          mixed: disagreement > 0.35,
        };
      }

      const tForSeg = pt.period ?? T;
      try {
        const depth = computeDepth(tForSeg, As, pt.amplitude);
        return {
          distance: pt.distance,
          amplitude: pt.amplitude,
          period: tForSeg,
          depth: Math.round(depth * 100) / 100,
          mixed: false,
        };
      } catch {
        return {
          distance: pt.distance,
          amplitude: pt.amplitude,
          period: tForSeg,
          depth: NaN,
          mixed: false,
        };
      }
    })
    .sort((a, b) => a.distance - b.distance);

  // Find max depth for the simple chart
  const validResults = results.filter((r) => !isNaN(r.depth));
  const maxDepth =
    validResults.length > 0
      ? Math.max(...validResults.map((r) => r.depth))
      : 1;
  const mixedCount = results.filter((r) => r.mixed).length;

  return (
    <ScrollView style={styles.container}>
      <Pressable onPress={() => router.back()} style={styles.backBtn}>
        <Text style={styles.backTxt}>{t("results.back")}</Text>
      </Pressable>

      <Text style={styles.title}>{t("results.title")}</Text>
      <View style={styles.subtitleRow}>
        <Text style={styles.subtitle}>
          {t("results.subtitle", { T, As, count: validResults.length })}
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

      {debug && (
        <MeasurementDiagnostics
          debug={debug}
          fallbackPeriod={T}
          fallbackConfidence={Tconf}
        />
      )}

      {mixedCount > 0 && (
        <View style={styles.warningCard}>
          <Text style={styles.warningTitle}>{t("results.mixed_title")}</Text>
          <Text style={styles.warningText}>
            {mixedCount === 1
              ? t("results.mixed_body_one", { count: mixedCount })
              : t("results.mixed_body_other", { count: mixedCount })}
          </Text>
        </View>
      )}

      {/* Data Table */}
      <View style={styles.table}>
        <View style={styles.headerRow}>
          <Text style={[styles.headerCell, { flex: 1 }]}>{t("results.col_dist")}</Text>
          <Text style={[styles.headerCell, { flex: 0.9 }]}>{t("results.col_period")}</Text>
          <Text style={[styles.headerCell, { flex: 1 }]}>{t("results.col_amp")}</Text>
          <Text style={[styles.headerCell, { flex: 1 }]}>{t("results.col_amp_ratio")}</Text>
          <Text style={[styles.headerCell, { flex: 1.2 }]}>{t("results.col_depth")}</Text>
        </View>
        {results.map((r, i) => (
          <View
            key={i}
            style={[
              styles.dataRow,
              i % 2 === 0 ? styles.evenRow : styles.oddRow,
            ]}
          >
            <Text style={[styles.dataCell, { flex: 1 }]}>
              {fmtNum(r.distance, 1)}
            </Text>
            <Text style={[styles.dataCell, { flex: 0.9 }]}>
              {fmtNum(r.period, 2)}
              {r.mixed ? t("results.row_mixed_suffix") : ""}
            </Text>
            <Text style={[styles.dataCell, { flex: 1 }]}>
              {fmtNum(r.amplitude, 2)}
            </Text>
            <Text style={[styles.dataCell, { flex: 1 }]}>
              {fmtNum(r.amplitude / As, 3)}
            </Text>
            <Text
              style={[
                styles.dataCell,
                { flex: 1.2, fontWeight: "600" },
                isNaN(r.depth) && { color: "#e24b4a" },
              ]}
            >
              {isNaN(r.depth) ? t("results.row_error") : fmtNum(r.depth, 2)}
            </Text>
          </View>
        ))}
      </View>

      {/* Simple Bar Chart */}
      <Text style={styles.chartTitle}>{t("results.chart_title")}</Text>
      <Text style={styles.hint}>
        {t("results.chart_hint")}
      </Text>
      <View style={styles.chart}>
        {validResults.map((r, i) => {
          const barHeight = (r.depth / maxDepth) * 160;
          return (
            <View key={i} style={styles.barColumn}>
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
              <Text style={styles.distLabel}>{fmtNum(r.distance, 1)}m</Text>
            </View>
          );
        })}
      </View>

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

      <Pressable onPress={() => router.back()} style={styles.newBtn}>
        <Text style={styles.newTxt}>{t("results.new_measurement")}</Text>
      </Pressable>

      <View style={{ height: 60 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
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
  warningCard: {
    backgroundColor: "rgba(239,159,39,0.12)",
    borderColor: "rgba(239,159,39,0.5)",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    marginBottom: 18,
  },
  warningTitle: {
    color: "#f3b75f",
    fontSize: 14,
    fontWeight: "700",
    marginBottom: 4,
  },
  warningText: {
    color: "#d8c5a3",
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
  trackTitle: {
    color: "#c8d6e5",
    fontSize: 11,
    fontWeight: "700",
    marginBottom: 5,
  },
  table: {
    borderRadius: 10,
    overflow: "hidden",
    borderWidth: 1,
    borderColor: "#1e2d42",
    marginBottom: 28,
  },
  headerRow: {
    flexDirection: "row",
    backgroundColor: "#132e4d",
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  headerCell: {
    fontSize: 12,
    fontWeight: "600",
    color: "#4fc3f7",
  },
  dataRow: {
    flexDirection: "row",
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  evenRow: {
    backgroundColor: "#0e1825",
  },
  oddRow: {
    backgroundColor: "#111e2e",
  },
  dataCell: {
    fontSize: 14,
    color: "#c8d6e5",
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
