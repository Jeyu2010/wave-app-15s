import { useState } from "react";
import {
  View,
  Text,
  TextInput,
  Pressable,
  ScrollView,
  StyleSheet,
  Alert,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import { useRouter } from "expo-router";

type MeasurementPoint = {
  id: number;
  distance: string;
  amplitude: string;
};

export default function InputScreen() {
  const router = useRouter();

  const [period, setPeriod] = useState("");
  const [refAmplitude, setRefAmplitude] = useState("");
  const [points, setPoints] = useState<MeasurementPoint[]>([
    { id: 1, distance: "", amplitude: "" },
  ]);

  function addPoint() {
    const newId = points.length > 0
      ? Math.max(...points.map((p) => p.id)) + 1
      : 1;
    setPoints([...points, { id: newId, distance: "", amplitude: "" }]);
  }

  function removePoint(id: number) {
    if (points.length <= 1) return;
    setPoints(points.filter((p) => p.id !== id));
  }

  function updatePoint(
    id: number,
    field: "distance" | "amplitude",
    value: string
  ) {
    setPoints(
      points.map((p) => (p.id === id ? { ...p, [field]: value } : p))
    );
  }

  function calculate() {
    const T = parseFloat(period);
    const As = parseFloat(refAmplitude);

    if (isNaN(T) || T <= 0) {
      Alert.alert("Error", "Enter a valid wave period (seconds)");
      return;
    }
    if (isNaN(As) || As <= 0) {
      Alert.alert("Error", "Enter a valid reference amplitude (meters)");
      return;
    }

    const validPoints = points
      .map((p) => ({
        distance: parseFloat(p.distance),
        amplitude: parseFloat(p.amplitude),
      }))
      .filter(
        (p) => !isNaN(p.distance) && !isNaN(p.amplitude) && p.amplitude > 0
      );

    if (validPoints.length === 0) {
      Alert.alert("Error", "Add at least one valid measurement point");
      return;
    }

    // Pass data to results screen via URL params
    (router as any).push({
      pathname: "/results",
      params: {
        T: T.toString(),
        As: As.toString(),
        points: JSON.stringify(validPoints),
      },
    });
  }

  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView style={styles.container}>
        <Text style={styles.title}>Wave → Depth</Text>
        <Text style={styles.subtitle}>
          Enter wave measurements to estimate the seabed depth profile
        </Text>

        {/* Wave Period */}
        <Text style={styles.label}>Wave period T (seconds)</Text>
        <TextInput
          style={styles.input}
          value={period}
          onChangeText={setPeriod}
          placeholder="e.g. 8"
          keyboardType="decimal-pad"
          placeholderTextColor="#999"
        />

        {/* Reference Amplitude */}
        <Text style={styles.label}>
          Reference amplitude A_s (meters)
        </Text>
        <Text style={styles.hint}>
          Wave amplitude at the start of shoaling
        </Text>
        <TextInput
          style={styles.input}
          value={refAmplitude}
          onChangeText={setRefAmplitude}
          placeholder="e.g. 0.5"
          keyboardType="decimal-pad"
          placeholderTextColor="#999"
        />

        {/* Measurement Points */}
        <Text style={styles.sectionTitle}>Measurement points</Text>
        <Text style={styles.hint}>
          Amplitude at each point along the shoaling zone
        </Text>

        {points.map((pt, index) => (
          <View key={pt.id} style={styles.pointRow}>
            <Text style={styles.pointLabel}>#{index + 1}</Text>
            <View style={styles.pointInputs}>
              <View style={styles.pointField}>
                <Text style={styles.smallLabel}>Distance (m)</Text>
                <TextInput
                  style={styles.smallInput}
                  value={pt.distance}
                  onChangeText={(v) => updatePoint(pt.id, "distance", v)}
                  placeholder="0"
                  keyboardType="decimal-pad"
                  placeholderTextColor="#999"
                />
              </View>
              <View style={styles.pointField}>
                <Text style={styles.smallLabel}>Amplitude (m)</Text>
                <TextInput
                  style={styles.smallInput}
                  value={pt.amplitude}
                  onChangeText={(v) => updatePoint(pt.id, "amplitude", v)}
                  placeholder="0"
                  keyboardType="decimal-pad"
                  placeholderTextColor="#999"
                />
              </View>
              {points.length > 1 && (
                <Pressable
                  onPress={() => removePoint(pt.id)}
                  style={styles.removeBtn}
                >
                  <Text style={styles.removeTxt}>✕</Text>
                </Pressable>
              )}
            </View>
          </View>
        ))}

        <Pressable onPress={addPoint} style={styles.addBtn}>
          <Text style={styles.addTxt}>+ Add point</Text>
        </Pressable>

        <Pressable onPress={calculate} style={styles.calcBtn}>
          <Text style={styles.calcTxt}>Calculate depth profile</Text>
        </Pressable>

        <View style={{ height: 60 }} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#0a0e17",
    padding: 20,
    paddingTop: 60,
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
    marginBottom: 28,
  },
  label: {
    fontSize: 14,
    fontWeight: "600",
    color: "#c8d6e5",
    marginBottom: 4,
  },
  hint: {
    fontSize: 12,
    color: "#5a7a9a",
    marginBottom: 8,
  },
  input: {
    backgroundColor: "#111e2e",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 10,
    padding: 14,
    fontSize: 16,
    color: "#e8f0fe",
    marginBottom: 20,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: "600",
    color: "#c8d6e5",
    marginTop: 8,
    marginBottom: 4,
  },
  pointRow: {
    flexDirection: "row",
    alignItems: "center",
    marginBottom: 12,
    gap: 8,
  },
  pointLabel: {
    fontSize: 14,
    fontWeight: "600",
    color: "#4fc3f7",
    width: 28,
  },
  pointInputs: {
    flex: 1,
    flexDirection: "row",
    gap: 8,
    alignItems: "center",
  },
  pointField: {
    flex: 1,
  },
  smallLabel: {
    fontSize: 11,
    color: "#5a7a9a",
    marginBottom: 4,
  },
  smallInput: {
    backgroundColor: "#111e2e",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 8,
    padding: 10,
    fontSize: 14,
    color: "#e8f0fe",
  },
  removeBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: "#2a1520",
    alignItems: "center",
    justifyContent: "center",
    marginTop: 16,
  },
  removeTxt: {
    color: "#e24b4a",
    fontSize: 14,
    fontWeight: "600",
  },
  addBtn: {
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderStyle: "dashed",
    borderRadius: 10,
    padding: 12,
    alignItems: "center",
    marginTop: 4,
    marginBottom: 20,
  },
  addTxt: {
    color: "#4fc3f7",
    fontSize: 14,
    fontWeight: "500",
  },
  calcBtn: {
    backgroundColor: "#4fc3f7",
    borderRadius: 10,
    padding: 16,
    alignItems: "center",
  },
  calcTxt: {
    color: "#0a0e17",
    fontSize: 16,
    fontWeight: "700",
  },
});
