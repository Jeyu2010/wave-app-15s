import { useState } from "react";
import {
  View,
  Text,
  TextInput,
  Pressable,
  ScrollView,
  StyleSheet,
  Alert,
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";

const COLOR_OPTIONS = [
  { label: "Red", color: "#e24b4a" },
  { label: "Orange", color: "#ef9f27" },
  { label: "Yellow", color: "#f9cb42" },
  { label: "Green", color: "#1D9E75" },
  { label: "Blue", color: "#4fc3f7" },
  { label: "Pink", color: "#d4537e" },
  { label: "White", color: "#e8f0fe" },
];

type BallConfig = {
  id: number;
  label: string;
  color: string;
  diameter: string;
};

export default function BallSetupScreen() {
  const router = useRouter();
  const { videoUri } = useLocalSearchParams();

  const [balls, setBalls] = useState<BallConfig[]>([
    { id: 1, label: "Red", color: "#e24b4a", diameter: "" },
  ]);

  function addBall() {
    if (balls.length >= 4) {
      Alert.alert("Maximum", "4 balls max for clean tracking");
      return;
    }

    const usedColors = balls.map((b) => b.label);
    const nextColor =
      COLOR_OPTIONS.find((c) => !usedColors.includes(c.label)) ||
      COLOR_OPTIONS[0];

    const newId =
      balls.length > 0
        ? Math.max(...balls.map((b) => b.id)) + 1
        : 1;

    setBalls([
      ...balls,
      {
        id: newId,
        label: nextColor.label,
        color: nextColor.color,
        diameter: "",
      },
    ]);
  }

  function removeBall(id: number) {
    if (balls.length <= 1) return;
    setBalls(balls.filter((b) => b.id !== id));
  }

  function updateDiameter(id: number, value: string) {
    setBalls(
      balls.map((b) => (b.id === id ? { ...b, diameter: value } : b))
    );
  }

  function selectColor(id: number, label: string, color: string) {
    setBalls(
      balls.map((b) =>
        b.id === id ? { ...b, label, color } : b
      )
    );
  }

  function proceed() {
    for (const ball of balls) {
      const d = parseFloat(ball.diameter);
      if (isNaN(d) || d <= 0) {
        Alert.alert(
          "Missing diameter",
          `Measure and enter the diameter for the ${ball.label} ball in meters before throwing it`
        );
        return;
      }
    }

    (router as any).push({
      pathname: "/annotate",
      params: {
        videoUri,
        balls: JSON.stringify(
          balls.map((b) => ({
            id: b.id,
            label: b.label,
            color: b.color,
            diameter: parseFloat(b.diameter),
          }))
        ),
      },
    });
  }

  return (
    <ScrollView style={styles.container}>
      <Pressable onPress={() => router.back()}>
        <Text style={styles.backTxt}>← Back</Text>
      </Pressable>

      <Text style={styles.title}>Ball setup</Text>
      <Text style={styles.subtitle}>
        Measure each ball's diameter before throwing it into the
        shoaling zone. The app will use it to calculate distance
        and wave amplitude automatically.
      </Text>

      <View style={styles.tipBox}>
        <Text style={styles.tipTitle}>How it works</Text>
        <Text style={styles.tipText}>
          1. The ball's real diameter + how big it looks on camera
          = distance to ball{"\n"}
          2. The ball bobbing up and down = wave amplitude + period{"\n"}
          3. Your formula turns that into depth
        </Text>
      </View>

      {balls.map((ball, index) => (
        <View key={ball.id} style={styles.ballCard}>
          <View style={styles.ballHeader}>
            <View
              style={[styles.colorDot, { backgroundColor: ball.color }]}
            />
            <Text style={styles.ballTitle}>Ball #{index + 1}</Text>
            {balls.length > 1 && (
              <Pressable onPress={() => removeBall(ball.id)}>
                <Text style={styles.removeBtn}>Remove</Text>
              </Pressable>
            )}
          </View>

          <Text style={styles.fieldLabel}>Ball color</Text>
          <View style={styles.colorRow}>
            {COLOR_OPTIONS.map((opt) => (
              <Pressable
                key={opt.label}
                onPress={() => selectColor(ball.id, opt.label, opt.color)}
                style={[
                  styles.colorOption,
                  { backgroundColor: opt.color },
                  ball.label === opt.label && styles.colorSelected,
                ]}
              />
            ))}
          </View>

          <Text style={styles.fieldLabel}>Diameter (meters)</Text>
          <Text style={styles.fieldHint}>
            Measure across the widest point with a ruler or tape
          </Text>
          <TextInput
            style={styles.input}
            value={ball.diameter}
            onChangeText={(v) => updateDiameter(ball.id, v)}
            placeholder="e.g. 0.22"
            keyboardType="decimal-pad"
            placeholderTextColor="#5a7a9a"
          />
        </View>
      ))}

      <Pressable onPress={addBall} style={styles.addBtn}>
        <Text style={styles.addTxt}>+ Add another ball</Text>
      </Pressable>

      <Pressable onPress={proceed} style={styles.nextBtn}>
        <Text style={styles.nextTxt}>Next → Track in video</Text>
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
    paddingTop: 56,
  },
  backTxt: {
    color: "#4fc3f7",
    fontSize: 14,
    fontWeight: "500",
    marginBottom: 16,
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
    lineHeight: 20,
    marginBottom: 16,
  },
  tipBox: {
    backgroundColor: "#111e2e",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 10,
    padding: 14,
    marginBottom: 20,
  },
  tipTitle: {
    fontSize: 13,
    fontWeight: "600",
    color: "#4fc3f7",
    marginBottom: 6,
  },
  tipText: {
    fontSize: 12,
    color: "#7a8ba3",
    lineHeight: 18,
  },
  ballCard: {
    backgroundColor: "#0e1825",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 12,
    padding: 16,
    marginBottom: 12,
  },
  ballHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginBottom: 12,
  },
  colorDot: {
    width: 14,
    height: 14,
    borderRadius: 7,
  },
  ballTitle: {
    fontSize: 15,
    fontWeight: "600",
    color: "#e8f0fe",
    flex: 1,
  },
  removeBtn: {
    color: "#e24b4a",
    fontSize: 12,
    fontWeight: "500",
  },
  fieldLabel: {
    fontSize: 12,
    color: "#5a7a9a",
    marginBottom: 6,
  },
  fieldHint: {
    fontSize: 11,
    color: "#3a5570",
    marginBottom: 6,
  },
  colorRow: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 14,
  },
  colorOption: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 2,
    borderColor: "transparent",
  },
  colorSelected: {
    borderColor: "#fff",
  },
  input: {
    backgroundColor: "#111e2e",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 10,
    padding: 12,
    fontSize: 15,
    color: "#e8f0fe",
  },
  addBtn: {
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderStyle: "dashed",
    borderRadius: 10,
    padding: 14,
    alignItems: "center",
    marginBottom: 20,
  },
  addTxt: {
    color: "#4fc3f7",
    fontSize: 14,
    fontWeight: "500",
  },
  nextBtn: {
    backgroundColor: "#4fc3f7",
    borderRadius: 10,
    padding: 16,
    alignItems: "center",
  },
  nextTxt: {
    color: "#0a0e17",
    fontSize: 16,
    fontWeight: "700",
  },
});