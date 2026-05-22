import { useState, useRef, useEffect } from "react";
import {
  View,
  Text,
  Image,
  TextInput,
  Pressable,
  ScrollView,
  StyleSheet,
  Alert,
  ActivityIndicator,
} from "react-native";
import * as ImagePicker from "expo-image-picker";
import { WebView } from "react-native-webview";
import { useRouter, useLocalSearchParams, Stack } from "expo-router";
import { ColorProfile } from "../lib/ballDetector";
import {
  VISION_ENGINE_HTML,
  handleVisionMessage,
  loadImage,
  sampleColor,
} from "../lib/visionEngine";

type RegisteredBall = {
  id: number;
  photoUri: string;
  colorProfile: ColorProfile;
  colorName: string;
  colorHex: string;
  diameter: string;
};

export default function BallRegisterScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const webviewRef = useRef<WebView>(null);
  const scrollRef = useRef<ScrollView>(null);

  // Optional caller hints — backwards-compatible defaults match the
  // original record-tab flow.
  const maxBalls = (() => {
    const raw = params.maxBalls;
    if (typeof raw !== "string") return 4;
    const n = parseInt(raw, 10);
    return isFinite(n) && n > 0 ? n : 4;
  })();
  const returnTo =
    typeof params.returnTo === "string" && params.returnTo.length > 0
      ? params.returnTo
      : "/(tabs)/record";

  const [step, setStep] = useState<string>("photo");
  const [currentPhoto, setCurrentPhoto] = useState<string | null>(null);
  const [engineReady, setEngineReady] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [imgDims, setImgDims] = useState<{
    width: number;
    height: number;
  } | null>(null);

  const [balls, setBalls] = useState<RegisteredBall[]>([]);
  const [sensitivity, setSensitivity] = useState<'low' | 'med' | 'high'>('med');

  async function takePhoto() {
    try {
      const result = await ImagePicker.launchCameraAsync({
        quality: 0.8,
        allowsEditing: false,
      });

      if (!result.canceled && result.assets[0]) {
        const uri = result.assets[0].uri;
        setImgDims(null);
        // WebView is conditionally mounted only in "loading"/"tap" — force
        // it to remount fresh so its "ready" message drives engineReady
        // from false → true for this photo.
        setEngineReady(false);
        setCurrentPhoto(uri);
        setStep("loading");
      }
    } catch (e) {
      Alert.alert("Error", "Could not take photo");
    }
  }

  // When the step changes the content layout shrinks/grows (e.g. the
  // 300px photo disappears going from "tap" → "done"); reset scroll so
  // the new content is visible at the top instead of offscreen.
  useEffect(() => {
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [step]);

  // The WebView emits "ready" exactly once on mount, which happens long
  // before the user takes a photo. Track readiness as its own state and
  // kick off the image load once both a photo and the engine are ready.
  useEffect(() => {
    if (!engineReady || !currentPhoto || step !== "loading") return;

    let cancelled = false;
    (async () => {
      try {
        const dims = await loadImage(webviewRef, currentPhoto);
        if (cancelled) return;
        setImgDims(dims);
        setStep("tap");
      } catch (e) {
        if (cancelled) return;
        Alert.alert("Error", "Could not load image for analysis");
        setStep("photo");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [engineReady, currentPhoto, step]);

  function onWebViewMsg(event: any) {
    handleVisionMessage(event);

    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg.type === "ready") {
        setEngineReady(true);
      }
    } catch {}
  }

  async function handleTap(event: any) {
    if (!engineReady || !imgDims || detecting) return;

    setDetecting(true);

    const { locationX, locationY } = event.nativeEvent;

    // Map display coordinates to image coordinates. The Pressable is now
    // 2x the old display size (sized via styles.photoZoom) so the user
    // can tap small balls more precisely; locationX/Y are local to the
    // 760x600 Pressable regardless of how the user scrolled within it.
    const containerWidth = 760;
    const containerHeight = 600;

    const scale = Math.min(
      containerWidth / imgDims.width,
      containerHeight / imgDims.height
    );

    const displayedWidth = imgDims.width * scale;
    const displayedHeight = imgDims.height * scale;
    const offsetX = (containerWidth - displayedWidth) / 2;
    const offsetY = (containerHeight - displayedHeight) / 2;

    const imgX = Math.round((locationX - offsetX) / scale);
    const imgY = Math.round((locationY - offsetY) / scale);

    if (imgX < 0 || imgY < 0 || imgX > imgDims.width || imgY > imgDims.height) {
      setDetecting(false);
      Alert.alert("Tap on the ball", "Make sure you tap directly on the ball");
      return;
    }

    try {
      // Sample with larger radius (25px) for better histogram
      const profile = await sampleColor(webviewRef, imgX, imgY, 25, sensitivity);

      if (!profile) {
        Alert.alert("Error", "Could not analyze color. Tap closer to the center.");
        setDetecting(false);
        return;
      }

      const colorInfo = hueToColorName(profile.huePeak);

      const newBall: RegisteredBall = {
        id: balls.length + 1,
        photoUri: currentPhoto!,
        colorProfile: profile,
        colorName: colorInfo.name,
        colorHex: colorInfo.hex,
        diameter: "",
      };

      setBalls([...balls, newBall]);
      setStep("done");
    } catch (e) {
      Alert.alert(
        "Error",
        "Color detection failed: " + (e instanceof Error ? e.message : "Unknown")
      );
    }

    setDetecting(false);
  }

  function hueToColorName(hue: number): { name: string; hex: string } {
    if (hue <= 15 || hue >= 345) return { name: "Red", hex: "#e24b4a" };
    if (hue <= 35) return { name: "Orange", hex: "#ef9f27" };
    if (hue <= 65) return { name: "Yellow", hex: "#f9cb42" };
    if (hue <= 150) return { name: "Green", hex: "#1D9E75" };
    if (hue <= 195) return { name: "Cyan", hex: "#5dcaa5" };
    if (hue <= 250) return { name: "Blue", hex: "#4fc3f7" };
    if (hue <= 290) return { name: "Purple", hex: "#7f77dd" };
    if (hue <= 345) return { name: "Pink", hex: "#d4537e" };
    return { name: "Red", hex: "#e24b4a" };
  }

  function updateDiameter(id: number, value: string) {
    setBalls(balls.map((b) => (b.id === id ? { ...b, diameter: value } : b)));
  }

  function removeBall(id: number) {
    setBalls(balls.filter((b) => b.id !== id));
  }

  function addAnother() {
    setStep("photo");
    setCurrentPhoto(null);
    setImgDims(null);
  }

  function proceed() {
    for (const ball of balls) {
      const d = parseFloat(ball.diameter);
      if (isNaN(d) || d <= 0) {
        Alert.alert(
          "Missing diameter",
          "Enter the diameter for the " + ball.colorName + " ball"
        );
        return;
      }
    }

    (router as any).push({
      pathname: returnTo,
      params: {
        registeredBalls: JSON.stringify(
          balls.map((b) => ({
            id: b.id,
            colorProfile: b.colorProfile,
            colorName: b.colorName,
            colorHex: b.colorHex,
            diameter: parseFloat(b.diameter),
          }))
        ),
      },
    });
  }

  const showEngine = step === "loading" || step === "tap";

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />

      {/* Vision engine WebView — mounted only while we need it and parked
          offscreen so it never steals layout space from the ScrollView. */}
      {showEngine && (
        <View pointerEvents="none" style={styles.engineHost}>
          <WebView
            ref={webviewRef}
            source={{ html: VISION_ENGINE_HTML }}
            style={styles.engineWebView}
            onMessage={onWebViewMsg}
            javaScriptEnabled
          />
        </View>
      )}

      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom: 40 }}
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="never"
        automaticallyAdjustContentInsets={false}
      >
        <View style={styles.headerRow}>
          <Pressable onPress={() => router.back()}>
            <Text style={styles.backTxt}>← Back</Text>
          </Pressable>
          <Text style={styles.title}>Register ball</Text>
          <View style={{ width: 50 }} />
        </View>

        {step === "photo" && (
          <View>
            <Text style={styles.subtitle}>
              Take a close-up photo of the ball so the app can learn its exact color
            </Text>
            <Pressable onPress={takePhoto} style={styles.snapBtn}>
              <Text style={styles.snapTxt}>Open camera</Text>
            </Pressable>
          </View>
        )}

        {step === "loading" && (
          <View style={styles.loadingWrap}>
            <ActivityIndicator color="#4fc3f7" size="large" />
            <Text style={styles.loadingTxt}>Loading image for analysis...</Text>
          </View>
        )}

        {step === "tap" && currentPhoto && (
          <View>
            <Text style={styles.subtitle}>
              Drag to pan, then tap the CENTER of the ball
            </Text>
            <View style={styles.sensRow}>
              <Text style={styles.sensLabel}>Color match:</Text>
              {(['low', 'med', 'high'] as const).map((level) => {
                const selected = sensitivity === level;
                const label = level === 'low' ? 'Low' : level === 'med' ? 'Med' : 'High';
                return (
                  <Pressable
                    key={level}
                    onPress={() => setSensitivity(level)}
                    style={[styles.sensBtn, selected && styles.sensBtnSelected]}
                  >
                    <Text style={[styles.sensBtnTxt, selected && styles.sensBtnTxtSelected]}>
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={styles.photoWrap}>
              <ScrollView
                style={{ flex: 1 }}
                contentContainerStyle={{ flexGrow: 1 }}
              >
                <ScrollView
                  horizontal
                  style={{ flex: 1 }}
                  contentContainerStyle={{ flexGrow: 1 }}
                >
                  <Pressable onPress={handleTap} style={styles.photoZoom}>
                    <Image
                      source={{ uri: currentPhoto }}
                      style={{ width: "100%", height: "100%" }}
                      resizeMode="contain"
                    />
                    {detecting && (
                      <View style={styles.detectOverlay}>
                        <ActivityIndicator color="#4fc3f7" />
                        <Text style={styles.detectTxt}>
                          Building color histogram...
                        </Text>
                      </View>
                    )}
                  </Pressable>
                </ScrollView>
              </ScrollView>
            </View>

            <Pressable
              onPress={() => {
                setStep("photo");
                setCurrentPhoto(null);
              }}
              style={styles.retakeBtn}
            >
              <Text style={styles.retakeTxt}>Retake photo</Text>
            </Pressable>
          </View>
        )}

        {step === "done" && currentPhoto && (
          <View>
            <View style={styles.donePhotoWrap}>
              <Image
                source={{ uri: currentPhoto }}
                style={styles.photo}
                resizeMode="contain"
              />
              <View style={styles.doneBadge}>
                <Text style={styles.doneBadgeTxt}>✓ Color detected</Text>
              </View>
            </View>
            <Text style={styles.subtitle}>
              Ball registered! Enter its diameter below.
            </Text>
          </View>
        )}

        {balls.length > 0 && (
          <View style={styles.ballList}>
            <Text style={styles.sectionTitle}>
              Your balls ({balls.length})
            </Text>

            {balls.map((ball) => (
              <View key={ball.id} style={styles.ballCard}>
                <View style={styles.ballHeader}>
                  <View
                    style={[
                      styles.colorSwatch,
                      { backgroundColor: ball.colorHex },
                    ]}
                  />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.ballName}>
                      {ball.colorName} ball
                    </Text>
                    <Text style={styles.ballHue}>
                      Peak hue: {ball.colorProfile.huePeak}°
                    </Text>
                  </View>
                  <Pressable onPress={() => removeBall(ball.id)}>
                    <Text style={styles.removeBtn}>✕</Text>
                  </Pressable>
                </View>

                <Text style={styles.fieldLabel}>Diameter (meters)</Text>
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

            {balls.length < maxBalls && step === "done" && (
              <Pressable onPress={addAnother} style={styles.addBtn}>
                <Text style={styles.addTxt}>+ Register another ball</Text>
              </Pressable>
            )}

            <Pressable onPress={proceed} style={styles.nextBtn}>
              <Text style={styles.nextTxt}>
                Next → Throw balls and record
              </Text>
            </Pressable>
          </View>
        )}

      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0a0e17" },
  // Park the vision-engine WebView far offscreen. With position:absolute
  // and a fixed size it stays out of layout entirely but still executes
  // JS — some WebView builds (notably under the new architecture) ignore
  // height:0/width:0 and reserve visible space, which was pushing the
  // ScrollView content down the page.
  engineHost: {
    position: "absolute",
    left: -10000,
    top: -10000,
    width: 1,
    height: 1,
    opacity: 0,
  },
  engineWebView: {
    width: 1,
    height: 1,
    backgroundColor: "transparent",
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingTop: 56,
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  backTxt: { color: "#4fc3f7", fontSize: 14, fontWeight: "500" },
  title: { color: "#e8f0fe", fontSize: 18, fontWeight: "700" },
  subtitle: {
    color: "#7a8ba3",
    fontSize: 14,
    lineHeight: 20,
    paddingHorizontal: 16,
    marginBottom: 12,
  },
  snapBtn: {
    backgroundColor: "#4fc3f7",
    marginHorizontal: 16,
    marginTop: 12,
    borderRadius: 10,
    padding: 14,
    alignItems: "center",
  },
  snapTxt: { color: "#0a0e17", fontSize: 16, fontWeight: "700" },
  loadingWrap: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 60,
  },
  loadingTxt: { color: "#7a8ba3", fontSize: 14, marginTop: 12 },
  sensRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  sensLabel: {
    color: "#7a8ba3",
    fontSize: 13,
    marginRight: 4,
  },
  sensBtn: {
    flex: 1,
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 8,
    paddingVertical: 8,
    alignItems: "center",
    backgroundColor: "#0e1825",
  },
  sensBtnSelected: {
    backgroundColor: "#4fc3f7",
    borderColor: "#4fc3f7",
  },
  sensBtnTxt: {
    color: "#7a8ba3",
    fontSize: 13,
    fontWeight: "600",
  },
  sensBtnTxtSelected: {
    color: "#0a0e17",
  },
  photoWrap: {
    height: 300,
    marginHorizontal: 16,
    borderRadius: 12,
    overflow: "hidden",
    backgroundColor: "#000",
    position: "relative",
  },
  // 2x the visible viewport so the photo lands big enough for precise
  // ball-center taps. Inner nested ScrollViews handle pan in both axes.
  photoZoom: {
    width: 760,
    height: 600,
    position: "relative",
  },
  photo: { width: "100%", height: "100%" },
  detectOverlay: {
    position: "absolute",
    top: 0, left: 0, right: 0, bottom: 0,
    backgroundColor: "rgba(0,0,0,0.5)",
    alignItems: "center",
    justifyContent: "center",
  },
  detectTxt: { color: "#fff", fontSize: 13, marginTop: 8 },
  donePhotoWrap: {
    height: 220,
    marginHorizontal: 16,
    marginBottom: 12,
    borderRadius: 12,
    overflow: "hidden",
    backgroundColor: "#000",
    borderWidth: 1,
    borderColor: "#1D9E75",
    position: "relative",
  },
  doneBadge: {
    position: "absolute",
    top: 10,
    right: 10,
    backgroundColor: "#1D9E75",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
  },
  doneBadgeTxt: {
    color: "#fff",
    fontSize: 12,
    fontWeight: "700",
  },
  retakeBtn: {
    alignSelf: "center",
    marginTop: 10,
    paddingVertical: 8,
    paddingHorizontal: 16,
  },
  retakeTxt: { color: "#e24b4a", fontSize: 13, fontWeight: "500" },
  ballList: { paddingHorizontal: 16, marginTop: 16 },
  sectionTitle: {
    color: "#c8d6e5",
    fontSize: 16,
    fontWeight: "600",
    marginBottom: 10,
  },
  ballCard: {
    backgroundColor: "#0e1825",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 12,
    padding: 14,
    marginBottom: 10,
  },
  ballHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginBottom: 12,
  },
  colorSwatch: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 2,
    borderColor: "#fff",
  },
  ballName: { color: "#e8f0fe", fontSize: 15, fontWeight: "600" },
  ballHue: { color: "#5a7a9a", fontSize: 11, marginTop: 2 },
  removeBtn: { color: "#e24b4a", fontSize: 16, fontWeight: "600" },
  fieldLabel: { color: "#5a7a9a", fontSize: 12, marginBottom: 6 },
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
    marginBottom: 12,
  },
  addTxt: { color: "#4fc3f7", fontSize: 14, fontWeight: "500" },
  nextBtn: {
    backgroundColor: "#4fc3f7",
    borderRadius: 10,
    padding: 16,
    alignItems: "center",
  },
  nextTxt: { color: "#0a0e17", fontSize: 16, fontWeight: "700" },
});