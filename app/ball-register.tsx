import { useState, useRef, useEffect, useMemo } from "react";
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
  PanResponder,
  Keyboard,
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
import {
  BALL_CIRCLE_NUDGE_DISPLAY_PX,
  BALL_CIRCLE_RESIZE_DISPLAY_PX,
  clampBallCircle,
  createInitialBallCircle,
  moveBallCircle,
  parseBallDiameterMeters,
  resizeBallCircle,
} from "../lib/ballRegistration";
import type { BallCircleSelection } from "../lib/ballRegistration";
import { BallSizeDrag } from "../components/ball-size-drag";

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
  const [circleSelection, setCircleSelection] =
    useState<BallCircleSelection | null>(null);
  const [proceeding, setProceeding] = useState(false);
  const proceedingRef = useRef(false);
  const photoViewportWidth = Math.max(280, viewportWidth - 32);
  const photoCanvasWidth = photoViewportWidth;
  const photoCanvasHeight = Math.min(
    460,
    Math.max(320, photoViewportWidth * 1.1)
  );
  const photoScale = imgDims
    ? Math.min(
        photoCanvasWidth / imgDims.width,
        photoCanvasHeight / imgDims.height
      )
    : 1;
  const displayedPhotoWidth = (imgDims?.width ?? 0) * photoScale;
  const displayedPhotoHeight = (imgDims?.height ?? 0) * photoScale;
  const photoOffsetX = (photoCanvasWidth - displayedPhotoWidth) / 2;
  const photoOffsetY = (photoCanvasHeight - displayedPhotoHeight) / 2;
  const circleSelectionRef = useRef<BallCircleSelection | null>(null);
  const imgDimsRef = useRef(imgDims);
  const photoScaleRef = useRef(photoScale);
  const gestureStartRef = useRef<{
    selection: BallCircleSelection;
    mode: "move" | "resize";
  } | null>(null);

  useEffect(() => {
    circleSelectionRef.current = circleSelection;
    imgDimsRef.current = imgDims;
    photoScaleRef.current = photoScale;
  }, [circleSelection, imgDims, photoScale]);

  const circlePanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (event) => {
          const selection = circleSelectionRef.current;
          if (!selection) return;
          const displayedDiameter = selection.radius * photoScaleRef.current * 2;
          const { locationX, locationY } = event.nativeEvent;
          // Keep most of even a very small circle available for moving. A
          // fixed 48-point corner zone would otherwise turn the whole circle
          // into a resize target once its displayed diameter fell below 48.
          const resizeZoneStart = Math.max(
            displayedDiameter * 0.62,
            displayedDiameter - 48
          );
          const isResizeHandle =
            locationX >= resizeZoneStart && locationY >= resizeZoneStart;
          gestureStartRef.current = {
            selection,
            mode: isResizeHandle ? "resize" : "move",
          };
        },
        onPanResponderMove: (_event, gesture) => {
          const start = gestureStartRef.current;
          const dimensions = imgDimsRef.current;
          if (!start || !dimensions) return;
          if (start.mode === "resize") {
            setCircleSelection(
              resizeBallCircle(
                start.selection,
                (gesture.dx + gesture.dy) / 2,
                photoScaleRef.current,
                dimensions.width,
                dimensions.height
              )
            );
          } else {
            setCircleSelection(
              moveBallCircle(
                start.selection,
                gesture.dx,
                gesture.dy,
                photoScaleRef.current,
                dimensions.width,
                dimensions.height
              )
            );
          }
        },
        onPanResponderRelease: () => {
          gestureStartRef.current = null;
        },
        onPanResponderTerminate: () => {
          gestureStartRef.current = null;
        },
      }),
    []
  );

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
        setCircleSelection(null);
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
        setCircleSelection(createInitialBallCircle(dims.width, dims.height));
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

  function handlePhotoTap(event: any) {
    if (!engineReady || !imgDims || detecting) return;

    const { locationX, locationY } = event.nativeEvent;

    const imgX = (locationX - photoOffsetX) / photoScale;
    const imgY = (locationY - photoOffsetY) / photoScale;

    if (imgX < 0 || imgY < 0 || imgX > imgDims.width || imgY > imgDims.height) {
      return;
    }
    const current =
      circleSelection ?? createInitialBallCircle(imgDims.width, imgDims.height);
    setCircleSelection(
      clampBallCircle(
        { ...current, x: imgX, y: imgY },
        imgDims.width,
        imgDims.height
      )
    );
  }

  const sizeDragStartRef = useRef<BallCircleSelection | null>(null);

  function beginSizeDrag() {
    sizeDragStartRef.current = circleSelectionRef.current;
  }

  function applySizeDrag(displayRadiusDelta: number) {
    const start = sizeDragStartRef.current;
    const dimensions = imgDimsRef.current;
    if (!start || !dimensions) return;
    setCircleSelection(
      resizeBallCircle(
        start,
        displayRadiusDelta,
        photoScaleRef.current,
        dimensions.width,
        dimensions.height
      )
    );
  }

  function adjustCircleSize(direction: -1 | 1) {
    if (!circleSelection || !imgDims) return;
    setCircleSelection(
      resizeBallCircle(
        circleSelection,
        direction * BALL_CIRCLE_RESIZE_DISPLAY_PX,
        photoScale,
        imgDims.width,
        imgDims.height
      )
    );
  }

  function nudgeCircle(displayDeltaX: number, displayDeltaY: number) {
    if (!circleSelection || !imgDims || detecting) return;
    setCircleSelection(
      moveBallCircle(
        circleSelection,
        displayDeltaX,
        displayDeltaY,
        photoScale,
        imgDims.width,
        imgDims.height
      )
    );
  }

  const selectedRadius = circleSelection?.radius ?? 0;
  const validCircle = circleSelection !== null && selectedRadius >= 3;

  async function confirmBallPosition() {
    if (!engineReady || !circleSelection || !validCircle || detecting) return;

    setDetecting(true);

    try {
      // The positioned circle is the foreground ball. The vision engine also
      // samples a surrounding ring so water/background colors are learned.
      const profile = await sampleColor(
        webviewRef,
        circleSelection.x,
        circleSelection.y,
        selectedRadius,
        sensitivity
      );

      if (!profile) {
        Alert.alert(t("ballRegister.err_title"), t("ballRegister.err_could_not_analyze"));
        setDetecting(false);
        return;
      }

      const sampledHue = profile.averageHue ?? profile.huePeak;
      const colorInfo = hueToColorName(sampledHue);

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
    setCircleSelection(null);
    setStep("photo");
  }

  function proceed() {
    if (!ball || proceedingRef.current) return;
    const diameterM = parseBallDiameterMeters(ball.diameter);
    if (diameterM === undefined) {
      Alert.alert(
        t("ballRegister.err_missing_diameter_title"),
        t("ballRegister.err_missing_diameter_msg", {
          color: t("ballRegister.color_" + ball.colorName),
        })
      );
      return;
    }
    proceedingRef.current = true;
    setProceeding(true);
    Keyboard.dismiss();
    try {
      (router as any).replace({
        pathname: returnTo,
        params: {
          registeredBalls: JSON.stringify([
            {
              id: ball.id,
              colorProfile: ball.colorProfile,
              colorName: ball.colorName,
              colorHex: ball.colorHex,
              diameter: diameterM,
            },
          ]),
        },
      });
    } catch {
      proceedingRef.current = false;
      setProceeding(false);
      Alert.alert(
        t("ballRegister.err_title"),
        t("ballRegister.err_could_not_continue")
      );
    }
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
              {t("ballRegister.adjust_circle")}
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
            <View
              style={[
                styles.photoWrap,
                { width: photoCanvasWidth, height: photoCanvasHeight },
              ]}
            >
              <Pressable
                onPress={handlePhotoTap}
                style={[
                  styles.photoCanvas,
                  { width: photoCanvasWidth, height: photoCanvasHeight },
                ]}
              >
                <Image
                  source={{ uri: currentPhoto }}
                  style={{ width: "100%", height: "100%" }}
                  resizeMode="contain"
                />
                {circleSelection && validCircle && (
                  <View
                    accessibilityLabel={t(
                      "ballRegister.circle_accessibility"
                    )}
                    style={[
                      styles.ballCircle,
                      {
                        width: selectedRadius * 2 * photoScale,
                        height: selectedRadius * 2 * photoScale,
                        borderRadius: selectedRadius * photoScale,
                        left:
                          photoOffsetX +
                          (circleSelection.x - selectedRadius) * photoScale,
                        top:
                          photoOffsetY +
                          (circleSelection.y - selectedRadius) * photoScale,
                      },
                    ]}
                    {...circlePanResponder.panHandlers}
                  >
                    <View pointerEvents="none" style={styles.circleCrossH} />
                    <View pointerEvents="none" style={styles.circleCrossV} />
                    <View pointerEvents="none" style={styles.resizeHandle}>
                      <View style={styles.resizeHandleDot} />
                    </View>
                  </View>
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
            </View>

            <View style={styles.moveControls}>
              <Text style={styles.moveLabel}>
                {t("ballRegister.circle_move")}
              </Text>
              <View style={styles.movePad}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("ballRegister.circle_up")}
                  disabled={detecting}
                  onPress={() =>
                    nudgeCircle(0, -BALL_CIRCLE_NUDGE_DISPLAY_PX)
                  }
                  style={[styles.moveBtn, detecting && styles.controlDisabled]}
                >
                  <Text style={styles.moveBtnText}>↑</Text>
                </Pressable>
                <View style={styles.moveMiddleRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("ballRegister.circle_left")}
                    disabled={detecting}
                    onPress={() =>
                      nudgeCircle(-BALL_CIRCLE_NUDGE_DISPLAY_PX, 0)
                    }
                    style={[styles.moveBtn, detecting && styles.controlDisabled]}
                  >
                    <Text style={styles.moveBtnText}>←</Text>
                  </Pressable>
                  <View style={styles.movePadCenter}>
                    <View style={styles.movePadDot} />
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("ballRegister.circle_right")}
                    disabled={detecting}
                    onPress={() =>
                      nudgeCircle(BALL_CIRCLE_NUDGE_DISPLAY_PX, 0)
                    }
                    style={[styles.moveBtn, detecting && styles.controlDisabled]}
                  >
                    <Text style={styles.moveBtnText}>→</Text>
                  </Pressable>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("ballRegister.circle_down")}
                  disabled={detecting}
                  onPress={() =>
                    nudgeCircle(0, BALL_CIRCLE_NUDGE_DISPLAY_PX)
                  }
                  style={[styles.moveBtn, detecting && styles.controlDisabled]}
                >
                  <Text style={styles.moveBtnText}>↓</Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.sizeControls}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("ballRegister.circle_smaller")}
                disabled={detecting}
                onPress={() => adjustCircleSize(-1)}
                style={[styles.sizeBtn, detecting && styles.controlDisabled]}
              >
                <Text style={styles.sizeBtnText}>−</Text>
              </Pressable>
              <View style={styles.sizeReadout}>
                <Text style={styles.sizeLabel}>
                  {t("ballRegister.circle_size")}
                </Text>
                <Text style={styles.sizeValue}>
                  {t("ballRegister.circle_size_value", {
                    pixels: Math.round(selectedRadius * 2),
                  })}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("ballRegister.circle_larger")}
                disabled={detecting}
                onPress={() => adjustCircleSize(1)}
                style={[styles.sizeBtn, detecting && styles.controlDisabled]}
              >
                <Text style={styles.sizeBtnText}>+</Text>
              </Pressable>
            </View>

            <View style={styles.sizeDragRow}>
              <BallSizeDrag
                disabled={detecting}
                accessibilityLabel={t("ballRegister.circle_drag_size")}
                onStart={beginSizeDrag}
                onDrag={applySizeDrag}
              />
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
                {t("ballRegister.confirm_position")}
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
                    {t(
                      ball.colorProfile.averageHue === undefined
                        ? "ballRegister.peak_hue"
                        : "ballRegister.average_hue",
                      {
                        hue:
                          ball.colorProfile.averageHue ??
                          ball.colorProfile.huePeak,
                      }
                    )}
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
                maxLength={12}
                placeholderTextColor="#5a7a9a"
              />
            </View>

            <Pressable
              disabled={proceeding}
              onPress={proceed}
              style={[styles.nextBtn, proceeding && styles.nextBtnDisabled]}
            >
              {proceeding ? (
                <ActivityIndicator color="#0a0e17" />
              ) : (
                <Text style={styles.nextTxt}>
                  {t("ballRegister.next_btn")}
                </Text>
              )}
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
    marginHorizontal: 16,
    borderRadius: 12,
    overflow: "hidden",
    backgroundColor: "#000",
    position: "relative",
  },
  photoCanvas: {
    position: "relative",
  },
  photo: { width: "100%", height: "100%" },
  ballCircle: {
    position: "absolute",
    borderWidth: 3,
    borderColor: "#4fc3f7",
    backgroundColor: "rgba(79, 195, 247, 0.12)",
    alignItems: "center",
    justifyContent: "center",
  },
  circleCrossH: {
    position: "absolute",
    width: 24,
    height: 2,
    borderRadius: 1,
    backgroundColor: "rgba(255,255,255,0.9)",
  },
  circleCrossV: {
    position: "absolute",
    width: 2,
    height: 24,
    borderRadius: 1,
    backgroundColor: "rgba(255,255,255,0.9)",
  },
  resizeHandle: {
    position: "absolute",
    width: 40,
    height: 40,
    right: -9,
    bottom: -9,
    alignItems: "center",
    justifyContent: "center",
  },
  resizeHandleDot: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 3,
    borderColor: "#fff",
    backgroundColor: "#4fc3f7",
  },
  moveControls: {
    marginTop: 10,
    alignItems: "center",
  },
  moveLabel: {
    color: "#9eb1c8",
    fontSize: 13,
    fontWeight: "600",
    marginBottom: 6,
  },
  movePad: {
    alignItems: "center",
    gap: 4,
  },
  moveMiddleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  moveBtn: {
    width: 48,
    height: 44,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#4fc3f7",
    backgroundColor: "#111e2e",
    alignItems: "center",
    justifyContent: "center",
  },
  moveBtnText: {
    color: "#e8f0fe",
    fontSize: 23,
    lineHeight: 25,
    fontWeight: "600",
  },
  movePadCenter: {
    width: 48,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  movePadDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: "#4fc3f7",
  },
  controlDisabled: { opacity: 0.45 },
  sizeControls: {
    marginTop: 10,
    marginHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 14,
  },
  sizeBtn: {
    width: 48,
    height: 44,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#4fc3f7",
    backgroundColor: "#111e2e",
    alignItems: "center",
    justifyContent: "center",
  },
  sizeBtnText: {
    color: "#e8f0fe",
    fontSize: 25,
    lineHeight: 27,
    fontWeight: "600",
  },
  sizeDragRow: {
    marginTop: 10,
    marginHorizontal: 16,
  },
  sizeReadout: {
    minWidth: 92,
    alignItems: "center",
  },
  sizeValue: {
    color: "#c8d6e5",
    fontSize: 13,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
    marginTop: 2,
  },
  sizeLabel: {
    color: "#9eb1c8",
    fontSize: 13,
    fontWeight: "600",
    textAlign: "center",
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
    justifyContent: "center",
    minHeight: 52,
  },
  nextBtnDisabled: { opacity: 0.65 },
  nextTxt: { color: "#0a0e17", fontSize: 16, fontWeight: "700" },
});
