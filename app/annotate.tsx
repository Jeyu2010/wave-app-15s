import { useState, useEffect } from "react";
import {
  View,
  Text,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Alert,
  ActivityIndicator,
} from "react-native";
import * as VideoThumbnails from "expo-video-thumbnails";
import { useLocalSearchParams, useRouter } from "expo-router";
import {
  fitSine,
  fitSineAtFrequency,
  pixelToReal,
} from "../lib/signalAnalysis";
import {
  computeDistance,
  DEFAULT_FOCAL_LENGTH_PX,
} from "../lib/distanceCalc";

const FRAME_COUNT = 24;
const FRAME_INTERVAL_MS = 250;

type BallInfo = {
  id: number;
  label: string;
  color: string;
  diameter: number;
};

type BallTap = {
  ballId: number;
  frameIndex: number;
  x: number;
  y: number;
};

type BallSize = {
  ballId: number;
  frameIndex: number;
  topY: number;
  bottomY: number;
  pixelDiameter: number;
};

export default function AnnotateScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();

  const videoUri = params.videoUri as string;
  const balls: BallInfo[] = JSON.parse(params.balls as string);

  // Frames
  const [frames, setFrames] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [currentFrame, setCurrentFrame] = useState(0);

  // Active ball
  const [activeBallIndex, setActiveBallIndex] = useState(0);
  const activeBall = balls[activeBallIndex];

  // Phases: size → track → done
  const [phase, setPhase] = useState<"size" | "track">("size");

  // Size measurement: tap top then bottom of ball
  const [sizeStep, setSizeStep] = useState<"top" | "bottom">("top");
  const [sizeTopY, setSizeTopY] = useState<number | null>(null);
  const [ballSizes, setBallSizes] = useState<BallSize[]>([]);

  // Tracking taps
  const [taps, setTaps] = useState<BallTap[]>([]);

  useEffect(() => {
    extractFrames();
  }, []);

  async function extractFrames() {
    try {
      const extracted: string[] = [];
      for (let i = 0; i < FRAME_COUNT; i++) {
        const time = i * FRAME_INTERVAL_MS;
        const result = await VideoThumbnails.getThumbnailAsync(
          videoUri,
          { time, quality: 0.8 }
        );
        extracted.push(result.uri);
      }
      setFrames(extracted);
    } catch (e) {
      Alert.alert("Error", "Could not extract frames");
    }
    setLoading(false);
  }

  // ---- SIZE PHASE ----

  function handleSizeTap(event: any) {
    const { locationY } = event.nativeEvent;

    if (sizeStep === "top") {
      setSizeTopY(locationY);
      setSizeStep("bottom");
    } else if (sizeStep === "bottom" && sizeTopY !== null) {
      const pixDiam = Math.abs(locationY - sizeTopY);

      if (pixDiam < 5) {
        Alert.alert("Too small", "Tap further apart — top and bottom of the ball");
        setSizeStep("top");
        setSizeTopY(null);
        return;
      }

      const existing = ballSizes.filter(
        (s) => s.ballId !== activeBall.id
      );
      setBallSizes([
        ...existing,
        {
          ballId: activeBall.id,
          frameIndex: currentFrame,
          topY: sizeTopY,
          bottomY: locationY,
          pixelDiameter: pixDiam,
        },
      ]);

      setSizeStep("top");
      setSizeTopY(null);

      // Auto move to next unsized ball
      const nextUnsized = balls.findIndex(
        (b, i) =>
          i > activeBallIndex &&
          !ballSizes.some((s) => s.ballId === b.id) &&
          b.id !== activeBall.id
      );

      if (nextUnsized >= 0) {
        setActiveBallIndex(nextUnsized);
      }
    }
  }

  function getBallSize(ballId: number): BallSize | undefined {
    return ballSizes.find((s) => s.ballId === ballId);
  }

  function allBallsSized(): boolean {
    return balls.every((b) => getBallSize(b.id) !== undefined);
  }

  function resetSize(ballId: number) {
    setBallSizes(ballSizes.filter((s) => s.ballId !== ballId));
    setSizeStep("top");
    setSizeTopY(null);
  }

  // ---- TRACK PHASE ----

  function handleTrackTap(event: any) {
    const { locationX, locationY } = event.nativeEvent;

    const filtered = taps.filter(
      (t) =>
        !(t.ballId === activeBall.id && t.frameIndex === currentFrame)
    );

    setTaps([
      ...filtered,
      {
        ballId: activeBall.id,
        frameIndex: currentFrame,
        x: locationX,
        y: locationY,
      },
    ]);

    // Auto-advance to next frame
    if (currentFrame < frames.length - 1) {
      setTimeout(() => setCurrentFrame(currentFrame + 1), 120);
    }
  }

  function getTapsForBall(ballId: number): BallTap[] {
    return taps
      .filter((t) => t.ballId === ballId)
      .sort((a, b) => a.frameIndex - b.frameIndex);
  }

  function getCurrentFrameTaps(): BallTap[] {
    return taps.filter((t) => t.frameIndex === currentFrame);
  }

  // ---- COMPUTE ----

  function computeResults() {
    const fps = 1000 / FRAME_INTERVAL_MS;

    // Sine-fit the ball with the most taps to derive both period
    // and a confidence score for the period estimate.
    let globalPeriod = 0;
    let globalFrequency = 0;
    let periodConfidence = 0;
    let bestTapCount = 0;

    for (const ball of balls) {
      const ballTaps = getTapsForBall(ball.id);
      if (ballTaps.length > bestTapCount && ballTaps.length >= 6) {
        try {
          const samples = ballTaps.map((t) => ({
            frameIndex: t.frameIndex,
            y: t.y,
          }));
          const fit = fitSine(samples, fps);
          bestTapCount = ballTaps.length;
          globalPeriod = fit.period;
          globalFrequency = fit.frequency;
          periodConfidence = fit.confidence;
        } catch {
          // singular fit — keep looking
        }
      }
    }

    if (globalPeriod <= 0) {
      Alert.alert(
        "Need more data",
        "Track balls across more frames. You need at least 2 full wave cycles " +
          "(ball bobbing up and down twice)."
      );
      return;
    }

    // Per-ball amplitude/distance using the global frequency.
    const ballResults: {
      label: string;
      color: string;
      amplitude: number;
      distance: number;
    }[] = [];

    for (const ball of balls) {
      const ballTaps = getTapsForBall(ball.id);
      const size = getBallSize(ball.id);

      if (ballTaps.length < 6 || !size) continue;

      try {
        const samples = ballTaps.map((t) => ({
          frameIndex: t.frameIndex,
          y: t.y,
        }));
        const fit = fitSineAtFrequency(samples, fps, globalFrequency);
        const realAmp = pixelToReal(
          fit.amplitude,
          size.pixelDiameter,
          ball.diameter
        );

        const dist = computeDistance(
          DEFAULT_FOCAL_LENGTH_PX,
          ball.diameter,
          size.pixelDiameter
        );

        ballResults.push({
          label: ball.label,
          color: ball.color,
          amplitude: realAmp,
          distance: Math.round(dist * 10) / 10,
        });
      } catch {
        // skip — singular fit on this ball
      }
    }

    if (ballResults.length === 0) {
      Alert.alert(
        "Not enough data",
        "Track each ball in at least 6 frames"
      );
      return;
    }

    // Sort by distance (furthest = deepest = reference)
    ballResults.sort((a, b) => b.distance - a.distance);
    const refAmplitude = ballResults[0].amplitude;

    // Build points for results screen
    const points = ballResults.map((br) => ({
      distance: br.distance,
      amplitude: br.amplitude,
    }));

    (router as any).push({
      pathname: "/results",
      params: {
        T: globalPeriod.toFixed(3),
        Tconf: periodConfidence.toFixed(3),
        As: refAmplitude.toFixed(4),
        points: JSON.stringify(points),
      },
    });
  }

  // ---- NAV ----

  function nextFrame() {
    if (currentFrame < frames.length - 1)
      setCurrentFrame(currentFrame + 1);
  }

  function prevFrame() {
    if (currentFrame > 0) setCurrentFrame(currentFrame - 1);
  }

  // ---- RENDER ----

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#4fc3f7" />
        <Text style={styles.loadTxt}>
          Extracting {FRAME_COUNT} frames...
        </Text>
      </View>
    );
  }

  if (frames.length === 0) {
    return (
      <View style={styles.center}>
        <Text style={styles.loadTxt}>No frames extracted</Text>
        <Pressable onPress={() => router.back()} style={{ marginTop: 16 }}>
          <Text style={styles.backTxt}>← Go back</Text>
        </Pressable>
      </View>
    );
  }

  const currentFrameTaps = getCurrentFrameTaps();
  const currentBallSize = getBallSize(activeBall.id);

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <Pressable onPress={() => router.back()}>
          <Text style={styles.backTxt}>← Back</Text>
        </Pressable>
        <Text style={styles.headerTitle}>
          {phase === "size" ? "Measure ball size" : "Track balls"}
        </Text>
        <Text style={styles.frameLabel}>
          {currentFrame + 1}/{frames.length}
        </Text>
      </View>

      {/* Ball tabs */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.ballBar}
      >
        {balls.map((ball, i) => {
          const sized = !!getBallSize(ball.id);
          const tapCount = getTapsForBall(ball.id).length;

          return (
            <Pressable
              key={ball.id}
              onPress={() => {
                setActiveBallIndex(i);
                setSizeStep("top");
                setSizeTopY(null);
              }}
              style={[
                styles.ballTab,
                i === activeBallIndex && {
                  borderColor: ball.color,
                  backgroundColor: "#132e4d",
                },
              ]}
            >
              <View
                style={[styles.dot, { backgroundColor: ball.color }]}
              />
              <Text style={styles.ballName}>{ball.label}</Text>
              <Text style={styles.ballStat}>
                {phase === "size"
                  ? sized
                    ? "✓"
                    : "—"
                  : `${tapCount}f`}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {/* Instruction */}
      <View style={styles.instrBox}>
        {phase === "size" ? (
          currentBallSize ? (
            <Text style={styles.instr}>
              {activeBall.label} ball: {currentBallSize.pixelDiameter.toFixed(0)} px diameter ✓
            </Text>
          ) : sizeStep === "top" ? (
            <Text style={styles.instr}>
              Tap the{" "}
              <Text style={{ color: activeBall.color, fontWeight: "700" }}>
                TOP edge
              </Text>{" "}
              of the {activeBall.label} ball
            </Text>
          ) : (
            <Text style={styles.instr}>
              Now tap the{" "}
              <Text style={{ color: activeBall.color, fontWeight: "700" }}>
                BOTTOM edge
              </Text>{" "}
              of the {activeBall.label} ball
            </Text>
          )
        ) : (
          <Text style={styles.instr}>
            Tap the center of the{" "}
            <Text style={{ color: activeBall.color, fontWeight: "700" }}>
              {activeBall.label}
            </Text>{" "}
            ball — auto-advances to next frame
          </Text>
        )}
      </View>

      {/* Frame */}
      <Pressable
        onPress={
          phase === "size" && !currentBallSize
            ? handleSizeTap
            : phase === "track"
            ? handleTrackTap
            : undefined
        }
        style={styles.frameWrap}
      >
        <Image
          source={{ uri: frames[currentFrame] }}
          style={styles.frame}
          resizeMode="contain"
        />

        {/* Size markers for current ball */}
        {phase === "size" && sizeTopY !== null && (
          <View
            style={[
              styles.edgeMarker,
              { top: sizeTopY - 2, borderColor: activeBall.color },
            ]}
          />
        )}
        {phase === "size" && currentBallSize && currentBallSize.ballId === activeBall.id && (
          <>
            <View
              style={[
                styles.edgeMarker,
                { top: currentBallSize.topY - 2, borderColor: activeBall.color },
              ]}
            />
            <View
              style={[
                styles.edgeMarker,
                { top: currentBallSize.bottomY - 2, borderColor: activeBall.color },
              ]}
            />
            <View
              style={[
                styles.sizeLine,
                {
                  top: Math.min(currentBallSize.topY, currentBallSize.bottomY),
                  height: currentBallSize.pixelDiameter,
                  left: 40,
                  borderColor: activeBall.color,
                },
              ]}
            />
          </>
        )}

        {/* Tracking markers on current frame */}
        {phase === "track" &&
          currentFrameTaps.map((tap, i) => {
            const ball = balls.find((b) => b.id === tap.ballId);
            return (
              <View
                key={i}
                style={[
                  styles.trackMarker,
                  {
                    left: tap.x - 12,
                    top: tap.y - 12,
                    borderColor: ball?.color || "#fff",
                  },
                ]}
              >
                <View
                  style={[
                    styles.trackDot,
                    { backgroundColor: ball?.color || "#fff" },
                  ]}
                />
              </View>
            );
          })}
      </Pressable>

      {/* Size phase: re-tap and proceed buttons */}
      {phase === "size" && currentBallSize && (
        <View style={styles.sizeActions}>
          <Pressable
            onPress={() => resetSize(activeBall.id)}
            style={styles.retapBtn}
          >
            <Text style={styles.retapTxt}>Re-measure</Text>
          </Pressable>

          {allBallsSized() && (
            <Pressable
              onPress={() => {
                setPhase("track");
                setCurrentFrame(0);
              }}
              style={styles.startTrackBtn}
            >
              <Text style={styles.startTrackTxt}>
                All sized → Start tracking
              </Text>
            </Pressable>
          )}
        </View>
      )}

      {/* Track phase: stats per ball */}
      {phase === "track" && (
        <View style={styles.statsRow}>
          {balls.map((ball) => {
            const count = getTapsForBall(ball.id).length;
            return (
              <View key={ball.id} style={styles.statChip}>
                <View
                  style={[styles.statDot, { backgroundColor: ball.color }]}
                />
                <Text style={styles.statTxt}>
                  {count}/{FRAME_COUNT}
                </Text>
              </View>
            );
          })}
        </View>
      )}

      {/* Frame navigation */}
      <View style={styles.navRow}>
        <Pressable
          onPress={prevFrame}
          style={[styles.navBtn, currentFrame === 0 && styles.disabled]}
        >
          <Text style={styles.navTxt}>← Prev</Text>
        </Pressable>

        <Text style={styles.navFrame}>
          {currentFrame + 1} / {frames.length}
        </Text>

        <Pressable
          onPress={nextFrame}
          style={[
            styles.navBtn,
            currentFrame === frames.length - 1 && styles.disabled,
          ]}
        >
          <Text style={styles.navTxt}>Next →</Text>
        </Pressable>
      </View>

      {/* Filmstrip */}
      <ScrollView
        horizontal
        style={styles.filmstrip}
        showsHorizontalScrollIndicator={false}
      >
        {frames.map((uri, i) => {
          const hasTap = taps.some(
            (t) => t.frameIndex === i && t.ballId === activeBall.id
          );
          return (
            <Pressable key={i} onPress={() => setCurrentFrame(i)}>
              <Image
                source={{ uri }}
                style={[
                  styles.thumb,
                  i === currentFrame && styles.thumbActive,
                  hasTap && styles.thumbDone,
                ]}
              />
            </Pressable>
          );
        })}
      </ScrollView>

      {/* Compute button */}
      {phase === "track" && (
        <Pressable onPress={computeResults} style={styles.computeBtn}>
          <Text style={styles.computeTxt}>
            Compute depth profile ({taps.length} taps)
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0a0e17" },
  center: {
    flex: 1,
    backgroundColor: "#0a0e17",
    alignItems: "center",
    justifyContent: "center",
  },
  loadTxt: { color: "#7a8ba3", fontSize: 14, marginTop: 12 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingTop: 56,
    paddingHorizontal: 16,
    paddingBottom: 6,
  },
  backTxt: { color: "#4fc3f7", fontSize: 14, fontWeight: "500" },
  headerTitle: { color: "#e8f0fe", fontSize: 15, fontWeight: "600" },
  frameLabel: { color: "#5a7a9a", fontSize: 12 },
  ballBar: { maxHeight: 42, paddingHorizontal: 12, marginBottom: 6 },
  ballTab: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1.5,
    borderColor: "#1e2d42",
    marginRight: 8,
    backgroundColor: "#0e1825",
  },
  dot: { width: 10, height: 10, borderRadius: 5 },
  ballName: { color: "#c8d6e5", fontSize: 13, fontWeight: "500" },
  ballStat: { color: "#5a7a9a", fontSize: 11 },
  instrBox: {
    backgroundColor: "#111e2e",
    paddingVertical: 8,
    paddingHorizontal: 14,
    marginHorizontal: 12,
    borderRadius: 8,
    marginBottom: 6,
  },
  instr: { color: "#c8d6e5", fontSize: 13, textAlign: "center" },
  frameWrap: {
    flex: 1,
    marginHorizontal: 12,
    borderRadius: 10,
    overflow: "hidden",
    backgroundColor: "#000",
    position: "relative",
  },
  frame: { width: "100%", height: "100%" },
  edgeMarker: {
    position: "absolute",
    left: 20,
    right: 20,
    height: 0,
    borderTopWidth: 2,
    borderStyle: "dashed",
  },
  sizeLine: {
    position: "absolute",
    width: 0,
    borderLeftWidth: 2,
    borderStyle: "dashed",
  },
  trackMarker: {
    position: "absolute",
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  trackDot: { width: 8, height: 8, borderRadius: 4 },
  sizeActions: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    gap: 8,
  },
  retapBtn: {
    alignSelf: "flex-start",
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: 6,
    backgroundColor: "#1a2030",
  },
  retapTxt: { color: "#e24b4a", fontSize: 12, fontWeight: "500" },
  startTrackBtn: {
    backgroundColor: "#1D9E75",
    borderRadius: 8,
    padding: 12,
    alignItems: "center",
  },
  startTrackTxt: { color: "#fff", fontSize: 14, fontWeight: "700" },
  statsRow: {
    flexDirection: "row",
    justifyContent: "center",
    gap: 12,
    paddingVertical: 6,
  },
  statChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "#111e2e",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  statDot: { width: 8, height: 8, borderRadius: 4 },
  statTxt: { color: "#7a8ba3", fontSize: 11 },
  navRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 6,
    paddingHorizontal: 16,
  },
  navBtn: {
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#1e2d42",
  },
  navTxt: { color: "#c8d6e5", fontSize: 13 },
  navFrame: { color: "#5a7a9a", fontSize: 12 },
  disabled: { opacity: 0.3 },
  filmstrip: {
    maxHeight: 48,
    paddingHorizontal: 12,
    marginVertical: 4,
  },
  thumb: {
    width: 42,
    height: 42,
    borderRadius: 5,
    marginRight: 4,
    borderWidth: 2,
    borderColor: "transparent",
  },
  thumbActive: { borderColor: "#4fc3f7" },
  thumbDone: { borderColor: "#1D9E75" },
  computeBtn: {
    backgroundColor: "#4fc3f7",
    marginHorizontal: 12,
    marginBottom: 28,
    marginTop: 4,
    borderRadius: 10,
    padding: 14,
    alignItems: "center",
  },
  computeTxt: { color: "#0a0e17", fontSize: 15, fontWeight: "700" },
});
