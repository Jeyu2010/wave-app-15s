import { View, Text, ScrollView, StyleSheet, Pressable } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import Svg, { Circle, Polyline, Rect } from "react-native-svg";
import { fmtNum } from "../src/i18n/format";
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
  focalPx?: number;
  focalSource?: string;
  referenceDiameterPx?: number;
  referencePitchDeg?: number;
  referenceRollDeg?: number;
  acceptedFrames?: number;
  lowConfidenceRejected?: number;
  sensorSamples?: number;
  recordingZoomPercent?: number;
  waterStrip?: {
    angleDeg: number;
    period: number;
    confidence: number;
    samples: number;
    angleCount?: number;
    usableFraction?: number;
  } | null;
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
        <View style={styles.debugCard}>
          <Text style={styles.debugTitle}>{t("results.diag_title")}</Text>
          <Text style={styles.debugText}>
            {t("results.diag_focal", {
              focal: debug.focalPx ?? "?",
              source: debug.focalSource ?? t("results.diag_focal_unknown_source"),
            })}
          </Text>
          <Text style={styles.debugText}>
            {debug.lowConfidenceRejected !== undefined
              ? t("results.diag_ball_rejected", {
                  ball: debug.referenceDiameterPx ?? "?",
                  used: debug.acceptedFrames ?? "?",
                  rejected: debug.lowConfidenceRejected,
                })
              : t("results.diag_ball", {
                  ball: debug.referenceDiameterPx ?? "?",
                  used: debug.acceptedFrames ?? "?",
                })}
          </Text>
          <Text style={styles.debugText}>
            {t("results.diag_tilt", {
              pitch: debug.referencePitchDeg ?? "?",
              roll: debug.referenceRollDeg ?? "?",
              sensors: debug.sensorSamples ?? 0,
            })}
          </Text>
          {debug.recordingZoomPercent !== undefined && (
            <Text style={styles.debugText}>
              Camera zoom: {debug.recordingZoomPercent}% (locked)
            </Text>
          )}
          {debug.waterStrip && (
            <Text style={styles.debugText}>
              Water strip: {fmtNum(debug.waterStrip.period, 2)}s · angle{" "}
              {fmtNum(debug.waterStrip.angleDeg, 0)}° · conf{" "}
              {fmtNum(debug.waterStrip.confidence * 100, 0)}% · samples{" "}
              {debug.waterStrip.samples}
              {debug.waterStrip.angleCount !== undefined
                ? ` · angles ${debug.waterStrip.angleCount}/7`
                : ""}
              {debug.waterStrip.usableFraction !== undefined
                ? ` · clean ${fmtNum(
                    debug.waterStrip.usableFraction * 100,
                    0
                  )}%`
                : ""}
            </Text>
          )}
          {debug.trackPath &&
            debug.trackPath.length >= 2 &&
            debug.imageWidth &&
            debug.imageHeight && (
              <View style={styles.trackPlot}>
                <Text style={styles.trackTitle}>Tracked ball path</Text>
                <Svg width="100%" height="160" viewBox="0 0 320 160">
                  <Rect
                    x="0"
                    y="0"
                    width="320"
                    height="160"
                    rx="8"
                    fill="#08111d"
                    stroke="#20344f"
                    strokeWidth="1"
                  />
                  <Polyline
                    points={debug.trackPath
                      .map(
                        (p) =>
                          `${(p.x / debug.imageWidth!) * 320},${
                            (p.y / debug.imageHeight!) * 160
                          }`
                      )
                      .join(" ")}
                    fill="none"
                    stroke="#4fc3f7"
                    strokeWidth="2"
                  />
                  {debug.trackPath.map((p, idx) => (
                    <Circle
                      key={`${p.f}-${idx}`}
                      cx={(p.x / debug.imageWidth!) * 320}
                      cy={(p.y / debug.imageHeight!) * 160}
                      r={idx === 0 ? 4 : 2.5}
                      fill={idx === 0 ? "#1D9E75" : "#ff4d57"}
                      opacity={Math.max(0.35, Math.min(1, p.c))}
                    />
                  ))}
                </Svg>
              </View>
            )}
        </View>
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
    padding: 12,
    marginBottom: 18,
  },
  debugTitle: {
    color: "#c8d6e5",
    fontSize: 14,
    fontWeight: "700",
    marginBottom: 6,
  },
  debugText: {
    color: "#7a8ba3",
    fontSize: 12,
    lineHeight: 18,
  },
  trackPlot: {
    marginTop: 12,
  },
  trackTitle: {
    color: "#c8d6e5",
    fontSize: 13,
    fontWeight: "700",
    marginBottom: 8,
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
