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
  useWindowDimensions,
} from "react-native";
import * as ImagePicker from "expo-image-picker";
import { WebView } from "react-native-webview";
import { useRouter, useLocalSearchParams, Stack } from "expo-router";
import { useTranslation } from "react-i18next";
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

type TapMarker = {
  imgX: number;
  imgY: number;
  displayX: number;
  displayY: number;
};

export default function BallRegisterScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const { t } = useTranslation();
  const { width: viewportWidth } = useWindowDimensions();
  const webviewRef = useRef<WebView>(null);
  const scrollRef = useRef<ScrollView>(null);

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

  const [ball, setBall] = useState<RegisteredBall | null>(null);
  const [sensitivity, setSensitivity] = useState<'low' | 'med' | 'high'>('med');
  const [tapMarker, setTapMarker] = useState<TapMarker | null>(null);
  const [edgeMarker, setEdgeMarker] = useState<TapMarker | null>(null);
  const photoViewportWidth = Math.max(280, viewportWidth - 32);
  const photoZoomWidth = Math.max(640, photoViewportWidth * 2);
  const photoZoomHeight = 600;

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
        setTapMarker(null);
        setEdgeMarker(null);
        setStep("loading");
      }
    } catch {
      Alert.alert(t("ballRegister.err_title"), t("ballRegister.err_could_not_take"));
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
      } catch {
        if (cancelled) return;
        Alert.alert(t("ballRegister.err_title"), t("ballRegister.err_could_not_load"));
        setStep("photo");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [engineReady, currentPhoto, step, t]);

  function onWebViewMsg(event: any) {
    handleVisionMessage(event);

    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg.type === "ready") {
        setEngineReady(true);
      }
    } catch {}
  }

  function handleTap(event: any) {
    if (!engineReady || !imgDims || detecting) return;

    const { locationX, locationY } = event.nativeEvent;

    const scale = Math.min(
      photoZoomWidth / imgDims.width,
      photoZoomHeight / imgDims.height
    );

    const displayedWidth = imgDims.width * scale;
    const displayedHeight = imgDims.height * scale;
    const offsetX = (photoZoomWidth - displayedWidth) / 2;
    const offsetY = (photoZoomHeight - displayedHeight) / 2;

    const imgX = Math.round((locationX - offsetX) / scale);
    const imgY = Math.round((locationY - offsetY) / scale);

    if (imgX < 0 || imgY < 0 || imgX > imgDims.width || imgY > imgDims.height) {
      Alert.alert(
        t("ballRegister.err_tap_on_ball_title"),
        t("ballRegister.err_tap_on_ball_msg")
      );
      return;
    }
    const marker = {
      imgX,
      imgY,
      displayX: offsetX + imgX * scale,
      displayY: offsetY + imgY * scale,
    };
    const existingRadius =
      tapMarker && edgeMarker
        ? Math.hypot(
            edgeMarker.imgX - tapMarker.imgX,
            edgeMarker.imgY - tapMarker.imgY
          )
        : 0;
    if (!tapMarker || (edgeMarker && existingRadius >= 3)) {
      setTapMarker(marker);
      setEdgeMarker(null);
    } else {
      setEdgeMarker(marker);
    }
  }

  const selectedRadius =
    tapMarker && edgeMarker
      ? Math.hypot(
          edgeMarker.imgX - tapMarker.imgX,
          edgeMarker.imgY - tapMarker.imgY
        )
      : 0;
  const validCircle = selectedRadius >= 3;

  async function confirmBallPosition() {
    if (!engineReady || !tapMarker || !validCircle || detecting) return;

    setDetecting(true);

    try {
      // The user-drawn circle is the foreground ball. The vision engine also
      // samples a surrounding ring so water/background colors are learned.
      const profile = await sampleColor(
        webviewRef,
        tapMarker.imgX,
        tapMarker.imgY,
        selectedRadius,
        sensitivity
      );

      if (!profile) {
        Alert.alert(t("ballRegister.err_title"), t("ballRegister.err_could_not_analyze"));
        setDetecting(false);
        return;
      }

      const colorInfo = hueToColorName(profile.huePeak);

      const newBall: RegisteredBall = {
        id: 1,
        photoUri: currentPhoto!,
        colorProfile: profile,
        colorName: colorInfo.name,
        colorHex: colorInfo.hex,
        diameter: "",
      };

      setBall(newBall);
      setStep("done");
    } catch (e) {
      Alert.alert(
        t("ballRegister.err_title"),
        t("ballRegister.err_detection_failed", {
          reason: e instanceof Error ? e.message : t("ballRegister.err_unknown"),
        })
      );
    }

    setDetecting(false);
  }

  // colorName is stored as a translation key suffix (e.g., "red") so the
  // value can be re-translated at display time across screens.
  function hueToColorName(hue: number): { name: string; hex: string } {
    if (hue <= 15 || hue >= 345) return { name: "red", hex: "#e24b4a" };
    if (hue <= 35) return { name: "orange", hex: "#ef9f27" };
    if (hue <= 65) return { name: "yellow", hex: "#f9cb42" };
    if (hue <= 150) return { name: "green", hex: "#1D9E75" };
    if (hue <= 195) return { name: "cyan", hex: "#5dcaa5" };
    if (hue <= 250) return { name: "blue", hex: "#4fc3f7" };
    if (hue <= 290) return { name: "purple", hex: "#7f77dd" };
    if (hue <= 345) return { name: "pink", hex: "#d4537e" };
    return { name: "red", hex: "#e24b4a" };
  }

  function updateDiameter(value: string) {
    setBall((b) => (b ? { ...b, diameter: value } : b));
  }

  function retakePhoto() {
    setBall(null);
    setCurrentPhoto(null);
    setImgDims(null);
    setTapMarker(null);
    setEdgeMarker(null);
    setStep("photo");
  }

  function proceed() {
    if (!ball) return;
    const d = parseFloat(ball.diameter);
    if (isNaN(d) || d <= 0) {
      Alert.alert(
        t("ballRegister.err_missing_diameter_title"),
        t("ballRegister.err_missing_diameter_msg", {
          color: t("ballRegister.color_" + ball.colorName),
        })
      );
      return;
    }

    (router as any).push({
      pathname: returnTo,
      params: {
        registeredBalls: JSON.stringify([
          {
            id: ball.id,
            colorProfile: ball.colorProfile,
            colorName: ball.colorName,
            colorHex: ball.colorHex,
            diameter: d,
          },
        ]),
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
            <Text style={styles.backTxt}>{t("ballRegister.back")}</Text>
          </Pressable>
          <Text style={styles.title}>{t("ballRegister.title")}</Text>
          <View style={{ width: 50 }} />
        </View>

        {step === "photo" && (
          <View>
            <Text style={styles.subtitle}>
              {t("ballRegister.subtitle_photo")}
            </Text>
            <Pressable onPress={takePhoto} style={styles.snapBtn}>
              <Text style={styles.snapTxt}>{t("ballRegister.open_camera")}</Text>
            </Pressable>
          </View>
        )}

        {step === "loading" && (
          <View style={styles.loadingWrap}>
            <ActivityIndicator color="#4fc3f7" size="large" />
            <Text style={styles.loadingTxt}>{t("ballRegister.loading_image")}</Text>
          </View>
        )}

        {step === "tap" && currentPhoto && (
          <View>
            <Text style={styles.subtitle}>
              {tapMarker
                ? validCircle
                  ? t("ballRegister.circle_ready")
                  : t("ballRegister.tap_edge")
                : t("ballRegister.tap_center")}
            </Text>
            <View style={styles.sensRow}>
              <Text style={styles.sensLabel}>{t("ballRegister.color_match")}</Text>
              {(['low', 'med', 'high'] as const).map((level) => {
                const selected = sensitivity === level;
                const label = t("ballRegister.sens_" + level);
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
                  <Pressable
                    onPress={handleTap}
                    style={[
                      styles.photoZoom,
                      { width: photoZoomWidth, height: photoZoomHeight },
                    ]}
                  >
                    <Image
                      source={{ uri: currentPhoto }}
                      style={{ width: "100%", height: "100%" }}
                      resizeMode="contain"
                    />
                    {tapMarker && (
                      <View
                        pointerEvents="none"
                        style={[
                          styles.tapCross,
                          {
                            left: tapMarker.displayX - 23,
                            top: tapMarker.displayY - 23,
                          },
                        ]}
                      >
                        <View style={styles.tapCrossH} />
                        <View style={styles.tapCrossV} />
                      </View>
                    )}
                    {tapMarker && validCircle && (
                      <View
                        pointerEvents="none"
                        style={[
                          styles.ballCircle,
                          {
                            width: selectedRadius * 2 * (
                              Math.min(
                                photoZoomWidth / Math.max(1, imgDims?.width ?? 1),
                                photoZoomHeight / Math.max(1, imgDims?.height ?? 1)
                              )
                            ),
                            height: selectedRadius * 2 * (
                              Math.min(
                                photoZoomWidth / Math.max(1, imgDims?.width ?? 1),
                                photoZoomHeight / Math.max(1, imgDims?.height ?? 1)
                              )
                            ),
                            borderRadius: selectedRadius * (
                              Math.min(
                                photoZoomWidth / Math.max(1, imgDims?.width ?? 1),
                                photoZoomHeight / Math.max(1, imgDims?.height ?? 1)
                              )
                            ),
                            left:
                              tapMarker.displayX -
                              selectedRadius *
                                Math.min(
                                  photoZoomWidth / Math.max(1, imgDims?.width ?? 1),
                                  photoZoomHeight / Math.max(1, imgDims?.height ?? 1)
                                ),
                            top:
                              tapMarker.displayY -
                              selectedRadius *
                                Math.min(
                                  photoZoomWidth / Math.max(1, imgDims?.width ?? 1),
                                  photoZoomHeight / Math.max(1, imgDims?.height ?? 1)
                                ),
                          },
                        ]}
                      />
                    )}
                    {detecting && (
                      <View style={styles.detectOverlay}>
                        <ActivityIndicator color="#4fc3f7" />
                        <Text style={styles.detectTxt}>
                          {t("ballRegister.building_histogram")}
                        </Text>
                      </View>
                    )}
                  </Pressable>
                </ScrollView>
              </ScrollView>
            </View>

            <Pressable
              onPress={confirmBallPosition}
              disabled={!validCircle || detecting}
              style={[
                styles.confirmBtn,
                (!validCircle || detecting) && styles.confirmBtnDisabled,
              ]}
            >
              <Text
                style={[
                  styles.confirmTxt,
                  (!validCircle || detecting) && styles.confirmTxtDisabled,
                ]}
              >
                {validCircle
                  ? t("ballRegister.confirm_position")
                  : tapMarker
                    ? t("ballRegister.place_edge_next")
                    : t("ballRegister.place_cursor_first")}
              </Text>
            </Pressable>

            <Pressable
              onPress={() => {
                retakePhoto();
              }}
              style={styles.retakeBtn}
            >
              <Text style={styles.retakeTxt}>{t("ballRegister.retake_photo")}</Text>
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
                <Text style={styles.doneBadgeTxt}>{t("ballRegister.color_detected_badge")}</Text>
              </View>
            </View>
            <Text style={styles.subtitle}>
              {t("ballRegister.ball_registered_msg")}
            </Text>
          </View>
        )}

        {ball && (
          <View style={styles.ballList}>
            <Text style={styles.sectionTitle}>{t("ballRegister.your_ball")}</Text>

            <View style={styles.ballCard}>
              <View style={styles.ballHeader}>
                <View
                  style={[
                    styles.colorSwatch,
                    { backgroundColor: ball.colorHex },
                  ]}
                />
                <View style={{ flex: 1 }}>
                  <Text style={styles.ballName}>
                    {t("ballRegister.ball_name", { color: t("ballRegister.color_" + ball.colorName) })}
                  </Text>
                  <Text style={styles.ballHue}>
                    {t("ballRegister.peak_hue", { hue: ball.colorProfile.huePeak })}
                  </Text>
                </View>
                <Pressable onPress={retakePhoto}>
                  <Text style={styles.removeBtn}>✕</Text>
                </Pressable>
              </View>

              <Text style={styles.fieldLabel}>{t("ballRegister.diameter_label")}</Text>
              <TextInput
                style={styles.input}
                value={ball.diameter}
                onChangeText={updateDiameter}
                placeholder={t("ballRegister.diameter_placeholder")}
                keyboardType="decimal-pad"
                placeholderTextColor="#5a7a9a"
              />
            </View>

            <Pressable onPress={proceed} style={styles.nextBtn}>
              <Text style={styles.nextTxt}>
                {t("ballRegister.next_btn")}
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
    position: "relative",
  },
  photo: { width: "100%", height: "100%" },
  tapCross: {
    position: "absolute",
    width: 46,
    height: 46,
    alignItems: "center",
    justifyContent: "center",
  },
  tapCrossH: {
    position: "absolute",
    width: 46,
    height: 3,
    backgroundColor: "#ff4d57",
  },
  tapCrossV: {
    position: "absolute",
    width: 3,
    height: 46,
    backgroundColor: "#ff4d57",
  },
  ballCircle: {
    position: "absolute",
    borderWidth: 3,
    borderColor: "#4fc3f7",
    backgroundColor: "rgba(79, 195, 247, 0.08)",
  },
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
  confirmBtn: {
    backgroundColor: "#4fc3f7",
    marginHorizontal: 16,
    marginTop: 14,
    borderRadius: 8,
    minHeight: 48,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  confirmBtnDisabled: {
    backgroundColor: "#1e2d42",
  },
  confirmTxt: {
    color: "#0a0e17",
    fontSize: 15,
    fontWeight: "700",
    textAlign: "center",
  },
  confirmTxtDisabled: {
    color: "#7a8ba3",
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
  nextBtn: {
    backgroundColor: "#4fc3f7",
    borderRadius: 10,
    padding: 16,
    alignItems: "center",
  },
  nextTxt: { color: "#0a0e17", fontSize: 16, fontWeight: "700" },
});
