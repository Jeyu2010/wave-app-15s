import { View, Text, ScrollView, StyleSheet, Pressable } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { computeDepth } from "../lib/depthSolver";

export default function ResultsScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();

  const T = parseFloat(params.T as string);
  const As = parseFloat(params.As as string);
  const TconfRaw = params.Tconf as string | undefined;
  const Tconf =
    TconfRaw !== undefined ? parseFloat(TconfRaw) : NaN;
  const points: {
    distance: number;
    amplitude: number;
    period?: number;
    periodConf?: number;
  }[] = JSON.parse(params.points as string);

  const confBadge = !isNaN(Tconf)
    ? Tconf >= 0.7
      ? { label: "high", color: "#1D9E75" }
      : Tconf >= 0.4
      ? { label: "med",  color: "#ef9f27" }
      : { label: "low",  color: "#e24b4a" }
    : null;

  // Compute depths — each segment uses its own fitted period.
  const results = points
    .map((pt) => {
      const tForSeg = pt.period ?? T;
      try {
        const branch = pt.amplitude < As ? "deep" : "shallow";
        const depth = computeDepth(
          tForSeg,
          As,
          pt.amplitude,
          branch as "shallow" | "deep"
        );
        return {
          distance: pt.distance,
          amplitude: pt.amplitude,
          period: tForSeg,
          depth: Math.round(depth * 100) / 100,
        };
      } catch {
        return {
          distance: pt.distance,
          amplitude: pt.amplitude,
          period: tForSeg,
          depth: NaN,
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

  return (
    <ScrollView style={styles.container}>
      <Pressable onPress={() => router.back()} style={styles.backBtn}>
        <Text style={styles.backTxt}>← Back</Text>
      </Pressable>

      <Text style={styles.title}>Depth profile</Text>
      <View style={styles.subtitleRow}>
        <Text style={styles.subtitle}>
          T = {T}s · A_s = {As}m · {validResults.length} points
        </Text>
        {confBadge && (
          <View
            style={[
              styles.confBadge,
              { backgroundColor: confBadge.color },
            ]}
          >
            <Text style={styles.confBadgeTxt}>
              T conf: {confBadge.label}
            </Text>
          </View>
        )}
      </View>

      {/* Data Table */}
      <View style={styles.table}>
        <View style={styles.headerRow}>
          <Text style={[styles.headerCell, { flex: 1 }]}>Dist (m)</Text>
          <Text style={[styles.headerCell, { flex: 0.9 }]}>T (s)</Text>
          <Text style={[styles.headerCell, { flex: 1 }]}>A_t (m)</Text>
          <Text style={[styles.headerCell, { flex: 1 }]}>A_t/A_s</Text>
          <Text style={[styles.headerCell, { flex: 1.2 }]}>Depth (m)</Text>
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
              {r.distance}
            </Text>
            <Text style={[styles.dataCell, { flex: 0.9 }]}>
              {r.period.toFixed(2)}
            </Text>
            <Text style={[styles.dataCell, { flex: 1 }]}>
              {r.amplitude}
            </Text>
            <Text style={[styles.dataCell, { flex: 1 }]}>
              {(r.amplitude / As).toFixed(3)}
            </Text>
            <Text
              style={[
                styles.dataCell,
                { flex: 1.2, fontWeight: "600" },
                isNaN(r.depth) && { color: "#e24b4a" },
              ]}
            >
              {isNaN(r.depth) ? "Error" : r.depth.toFixed(2)}
            </Text>
          </View>
        ))}
      </View>

      {/* Simple Bar Chart */}
      <Text style={styles.chartTitle}>Depth profile visualization</Text>
      <Text style={styles.hint}>
        Bar height represents depth — taller = deeper
      </Text>
      <View style={styles.chart}>
        {validResults.map((r, i) => {
          const barHeight = (r.depth / maxDepth) * 160;
          return (
            <View key={i} style={styles.barColumn}>
              <Text style={styles.depthLabel}>{r.depth}m</Text>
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
              <Text style={styles.distLabel}>{r.distance}m</Text>
            </View>
          );
        })}
      </View>

      {/* Summary */}
      <View style={styles.summaryRow}>
        <View style={styles.summaryCard}>
          <Text style={styles.summaryLabel}>Shallowest</Text>
          <Text style={styles.summaryValue}>
            {validResults.length > 0
              ? Math.min(...validResults.map((r) => r.depth)).toFixed(2) +
                " m"
              : "—"}
          </Text>
        </View>
        <View style={styles.summaryCard}>
          <Text style={styles.summaryLabel}>Deepest</Text>
          <Text style={styles.summaryValue}>
            {validResults.length > 0
              ? maxDepth.toFixed(2) + " m"
              : "—"}
          </Text>
        </View>
      </View>

      <Pressable onPress={() => router.back()} style={styles.newBtn}>
        <Text style={styles.newTxt}>New measurement</Text>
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