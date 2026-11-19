import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import * as VideoThumbnails from "expo-video-thumbnails";
import { WebView } from "react-native-webview";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import {
  deleteLocalFileQuietly,
  deleteLocalFilesQuietly,
} from "../lib/fileCleanup";
import {
  VISION_ENGINE_HTML,
  handleVisionMessage,
  loadImage,
  measureBallEdgeFit,
  sampleColor,
  type BallEdgeFit,
} from "../lib/visionEngine";
import {
  buildCircling2Selection,
  circling2AnchorPlan,
  type Circling2Selection,
} from "../lib/circling2";
import type { ColorProfile } from "../lib/ballDetector";
import {
  BALL_CIRCLE_NUDGE_DISPLAY_PX,
  BALL_CIRCLE_RESIZE_DISPLAY_PX,
  MAX_BALL_CIRCLE_ZOOM,
  MAX_BALL_DIAMETER_PX,
  MIN_BALL_CIRCLE_ZOOM,
  ballCircleViewportTransform,
  ballEdgeFitLevel,
  ballFillZoom,
  clampBallCircle,
  createInitialBallCircle,
  moveBallCircle,
  resizeBallCircle,
  setBallCircleRadius,
  stepBallCircleZoom,
  viewportPointToImagePoint,
} from "../lib/ballRegistration";
import type { BallCircleSelection } from "../lib/ballRegistration";
import { BallSizeSlider } from "../components/ball-size-slider";
import { fmtInt } from "../src/i18n/format";

// Wait this long after the circle stops changing before re-reading its edge.
const EDGE_FIT_DEBOUNCE_MS = 200;
// Circles closer than this, in image pixels, count as the same circle.
const SAME_CIRCLE_PX = 0.1;

const EDGE_FIT_COLORS = {
  good: "#4caf50",
  fair: "#ffb300",
  poor: "#e24b4a",
} as const;

function sameCircle(
  a: { x: number; y: number; radius: number },
  b: { x: number; y: number; radius: number }
): boolean {
  return (
    Math.abs(a.x - b.x) < SAME_CIRCLE_PX &&
    Math.abs(a.y - b.y) < SAME_CIRCLE_PX &&
    Math.abs(a.radius - b.radius) < SAME_CIRCLE_PX
  );
}

export default function BallSeedScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const { width: viewportWidth } = useWindowDimensions();
  const { t } = useTranslation();

  const videoUri = params.videoUri as string;
  const registeredBalls = params.registeredBalls as string;
  const motionUri = params.motionUri as string | undefined;
  const videoDurationMs = params.videoDurationMs as string | undefined;
  const cameraZoomFactor = params.cameraZoomFactor as string | undefined;
  const cameraZoom = params.cameraZoom as string | undefined;
  const cameraMetadata = params.cameraMetadata as string | undefined;
  const frameUriRef = useRef<string | null>(null);
  const handedOffRef = useRef(false);
  const webviewRef = useRef<WebView>(null);

  // One anchor per complete analysis section: 5 s, then 65 s, 125 s and 185 s
  // as the recording gets longer. Incomplete sections are never offered.
  const anchors = useMemo(
    () => circling2AnchorPlan(Number(videoDurationMs)),
    [videoDurationMs]
  );
  const [anchorIndex, setAnchorIndex] = useState(0);
  const anchor = anchors[anchorIndex];
  const selectedFrameTimeMs = (anchor?.anchorTimeSec ?? 0) * 1000;
  const isFinalAnchor = anchorIndex >= anchors.length - 1;

  // Circling1 chose the match sensitivity. Every Circling2 profile is built
  // with the same setting so their matching windows stay comparable.
  const registeredSensitivity = useMemo((): "low" | "med" | "high" => {
    try {
      const parsed: { colorProfile?: ColorProfile }[] =
        JSON.parse(registeredBalls);
      return parsed[0]?.colorProfile?.sensitivity ?? "med";
    } catch {
      return "med";
    }
  }, [registeredBalls]);

  const [frame, setFrame] = useState<{
    uri: string;
    width: number;
    height: number;
  } | null>(null);
  const [circleSelection, setCircleSelection] =
    useState<BallCircleSelection | null>(null);
  const [zoomLevel, setZoomLevel] = useState(MIN_BALL_CIRCLE_ZOOM);
  const [zoomFocus, setZoomFocus] = useState({ x: 0, y: 0 });
  const [error, setError] = useState<string | null>(null);
  const [engineReady, setEngineReady] = useState(false);
  const [imageLoaded, setImageLoaded] = useState(false);
  const [profiling, setProfiling] = useState(false);
  // The edge read for the circle it was measured on, so a reply that arrives
  // after the circle moved is shown as stale rather than as the current fit.
  const [edgeFit, setEdgeFit] = useState<{
    circle: BallCircleSelection;
    fit: BallEdgeFit;
  } | null>(null);
  const [selections, setSelections] = useState<Circling2Selection[]>([]);
  const selectionsRef = useRef<Circling2Selection[]>([]);
  useEffect(() => {
    selectionsRef.current = selections;
  }, [selections]);

  const frameCanvasWidth = Math.max(280, viewportWidth - 24);
  const frameCanvasHeight = Math.min(
    420,
    Math.max(280, frameCanvasWidth * 0.92)
  );
  const viewportTransform = ballCircleViewportTransform(
    frame?.width ?? 1,
    frame?.height ?? 1,
    frameCanvasWidth,
    frameCanvasHeight,
    zoomLevel,
    zoomFocus.x,
    zoomFocus.y
  );
  const displayScale = viewportTransform.scale;
  const circleSelectionRef = useRef<BallCircleSelection | null>(null);
  const frameRef = useRef(frame);
  const displayScaleRef = useRef(displayScale);
  const zoomLevelRef = useRef(zoomLevel);
  const zoomFocusRef = useRef(zoomFocus);
  const gestureStartRef = useRef<BallCircleSelection | null>(null);
  const canvasPanStartRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    circleSelectionRef.current = circleSelection;
    frameRef.current = frame;
    displayScaleRef.current = displayScale;
    zoomLevelRef.current = zoomLevel;
    zoomFocusRef.current = zoomFocus;
  }, [circleSelection, displayScale, frame, zoomFocus, zoomLevel]);

  const circlePanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (event) => {
          const selection = circleSelectionRef.current;
          if (!selection) return;
          gestureStartRef.current = selection;
        },
        onPanResponderMove: (_event, gesture) => {
          const start = gestureStartRef.current;
          const currentFrame = frameRef.current;
          if (!start || !currentFrame) return;
          setCircleSelection(
            moveBallCircle(
              start,
              gesture.dx,
              gesture.dy,
              displayScaleRef.current,
              currentFrame.width,
              currentFrame.height
            )
          );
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

  const canvasPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_event, gesture) =>
          zoomLevelRef.current > MIN_BALL_CIRCLE_ZOOM &&
          Math.hypot(gesture.dx, gesture.dy) > 3,
        onPanResponderGrant: () => {
          canvasPanStartRef.current = zoomFocusRef.current;
        },
        onPanResponderMove: (_event, gesture) => {
          const start = canvasPanStartRef.current;
          const currentFrame = frameRef.current;
          if (!start || !currentFrame) return;
          const scale = Math.max(0.0001, displayScaleRef.current);
          setZoomFocus({
            x: Math.max(
              0,
              Math.min(currentFrame.width, start.x - gesture.dx / scale)
            ),
            y: Math.max(
              0,
              Math.min(currentFrame.height, start.y - gesture.dy / scale)
            ),
          });
        },
        onPanResponderRelease: () => {
          canvasPanStartRef.current = null;
        },
        onPanResponderTerminate: () => {
          canvasPanStartRef.current = null;
        },
      }),
    []
  );

  useEffect(() => {
    let cancelled = false;
    setFrame(null);
    setCircleSelection(null);
    setEdgeFit(null);
    setZoomLevel(MIN_BALL_CIRCLE_ZOOM);
    setZoomFocus({ x: 0, y: 0 });
    setError(null);
    setImageLoaded(false);
    (async () => {
      try {
        const thumbnail = await VideoThumbnails.getThumbnailAsync(videoUri, {
          time: selectedFrameTimeMs,
          quality: 1,
        });
        if (cancelled) {
          await deleteLocalFileQuietly(thumbnail.uri);
          return;
        }
        const previousUri = frameUriRef.current;
        frameUriRef.current = thumbnail.uri;
        const nextFrame = {
          uri: thumbnail.uri,
          width: thumbnail.width ?? 1,
          height: thumbnail.height ?? 1,
        };
        setFrame(nextFrame);
        const saved = selectionsRef.current.find(
          (item) => item.sectionIndex === anchor?.sectionIndex
        );
        setCircleSelection(
          saved
            ? clampBallCircle(
                {
                  x: saved.normalizedCenterX * nextFrame.width,
                  y: saved.normalizedCenterY * nextFrame.height,
                  radius: (saved.normalizedDiameter * nextFrame.width) / 2,
                },
                nextFrame.width,
                nextFrame.height
              )
            : createInitialBallCircle(nextFrame.width, nextFrame.height)
        );
        setZoomFocus({ x: nextFrame.width / 2, y: nextFrame.height / 2 });
        if (previousUri && previousUri !== thumbnail.uri) {
          await deleteLocalFileQuietly(previousUri);
        }
      } catch {
        if (cancelled) return;
        setError(t("ballSeed.error_load"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [anchor?.sectionIndex, selectedFrameTimeMs, t, videoUri]);

  useEffect(() => {
    return () => {
      if (handedOffRef.current) return;
      void deleteLocalFilesQuietly([
        frameUriRef.current,
        videoUri,
        motionUri,
      ]);
    };
  }, [motionUri, videoUri]);

  function onWebViewMsg(event: any) {
    handleVisionMessage(event);
    try {
      if (JSON.parse(event.nativeEvent.data).type === "ready") {
        setEngineReady(true);
      }
    } catch {}
  }

  // The anchor frame has to be inside the vision engine before its appearance
  // profile can be sampled. Load it as soon as both the frame and the engine
  // are available; the circle itself is edited from the React Native image.
  useEffect(() => {
    if (!engineReady || !frame) return;
    let cancelled = false;
    setImageLoaded(false);
    (async () => {
      try {
        await loadImage(webviewRef, frame.uri);
        if (!cancelled) setImageLoaded(true);
      } catch {
        if (!cancelled) setError(t("ballSeed.error_profile"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [engineReady, frame, t]);

  // Re-reads the ball's edge around the circle once it stops changing. Feeds
  // both the fit meter and the suggested snapped circle.
  useEffect(() => {
    if (!imageLoaded || !circleSelection) return;
    if (circleSelection.radius < 3) return;
    let cancelled = false;
    const circle = circleSelection;
    const timer = setTimeout(() => {
      measureBallEdgeFit(webviewRef, circle.x, circle.y, circle.radius)
        .then((fit) => {
          if (!cancelled) setEdgeFit({ circle, fit });
        })
        .catch(() => {
          if (!cancelled) setEdgeFit(null);
        });
    }, EDGE_FIT_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [circleSelection, imageLoaded]);

  /**
   * Moves the circle onto the edge the app found and zooms in until the ball
   * fills about half the viewer, so the person can check the outline.
   */
  function snapToEdge() {
    const snapped = edgeFit?.fit.snapped;
    if (!frame || !snapped) return;
    setCircleSelection(
      clampBallCircle(
        { x: snapped.x, y: snapped.y, radius: snapped.radius },
        frame.width,
        frame.height
      )
    );
    const fillZoom = ballFillZoom(
      snapped.radius,
      frame.width,
      frame.height,
      frameCanvasWidth,
      frameCanvasHeight
    );
    setZoomFocus({ x: snapped.x, y: snapped.y });
    if (fillZoom > zoomLevel) setZoomLevel(fillZoom);
  }

  function handleFrameTap(locationX: number, locationY: number) {
    if (!frame) return;
    const point = viewportPointToImagePoint(
      locationX,
      locationY,
      viewportTransform,
      frame.width,
      frame.height
    );
    if (!point) return;
    const current =
      circleSelection ?? createInitialBallCircle(frame.width, frame.height);
    setCircleSelection(
      clampBallCircle(
        { ...current, x: point.x, y: point.y },
        frame.width,
        frame.height
      )
    );
  }

  function nudgeCircle(displayDeltaX: number, displayDeltaY: number) {
    if (!frame || !circleSelection) return;
    setCircleSelection(
      moveBallCircle(
        circleSelection,
        displayDeltaX,
        displayDeltaY,
        displayScale,
        frame.width,
        frame.height
      )
    );
  }

  function applySizeSlider(diameterPx: number) {
    const currentFrame = frameRef.current;
    const start = circleSelectionRef.current;
    if (!start || !currentFrame) return;
    setCircleSelection(
      setBallCircleRadius(
        start,
        diameterPx / 2,
        currentFrame.width,
        currentFrame.height
      )
    );
  }

  function adjustCircleSize(direction: -1 | 1) {
    if (!frame || !circleSelection) return;
    setCircleSelection(
      resizeBallCircle(
        circleSelection,
        direction * BALL_CIRCLE_RESIZE_DISPLAY_PX,
        displayScale,
        frame.width,
        frame.height
      )
    );
  }

  function adjustZoom(direction: -1 | 1) {
    if (!frame) return;
    const nextZoom = stepBallCircleZoom(zoomLevel, direction);
    if (nextZoom === zoomLevel) return;
    const focus = circleSelection ?? {
      x: frame.width / 2,
      y: frame.height / 2,
      radius: 0,
    };
    setZoomFocus({ x: focus.x, y: focus.y });
    setZoomLevel(nextZoom);
  }

  const seedRadius = circleSelection?.radius ?? 0;
  const validSeedCircle = circleSelection !== null && seedRadius >= 3;
  const canSubmit =
    validSeedCircle && imageLoaded && !profiling && anchor !== undefined;

  const edgeFitCurrent =
    edgeFit !== null &&
    circleSelection !== null &&
    sameCircle(edgeFit.circle, circleSelection);
  const snappedCircle = edgeFit?.fit.snapped ?? null;
  const canSnap =
    snappedCircle !== null &&
    circleSelection !== null &&
    !sameCircle(snappedCircle, circleSelection);
  const edgeFitLevel = edgeFit ? ballEdgeFitLevel(edgeFit.fit.drawnFit) : "poor";
  const edgeFitMessage = !edgeFit
    ? t("ballSeed.edge_fit_checking")
    : !snappedCircle && edgeFitLevel !== "good"
      ? t("ballSeed.edge_fit_none")
      : t(`ballSeed.edge_fit_${edgeFitLevel}`);

  function startProcessing(allSelections: Circling2Selection[]) {
    handedOffRef.current = true;
    const navParams: Record<string, string> = {
      videoUri,
      registeredBalls,
      ballSeeds: JSON.stringify(allSelections),
    };
    if (motionUri) navParams.motionUri = motionUri;
    if (videoDurationMs) navParams.videoDurationMs = videoDurationMs;
    if (cameraZoomFactor) navParams.cameraZoomFactor = cameraZoomFactor;
    if (cameraZoom) navParams.cameraZoom = cameraZoom;
    if (cameraMetadata) navParams.cameraMetadata = cameraMetadata;

    (router as any).replace({
      pathname: "/processing",
      params: navParams,
    });
  }

  /**
   * Records PXD2, P2 and the section's appearance profile, then moves on.
   * The circle is already in anchor-frame pixels because every editor gesture
   * divides by the viewport scale, so the display zoom never reaches storage.
   */
  async function confirmSection() {
    if (!frame || !circleSelection || !canSubmit || !anchor) return;
    setProfiling(true);
    try {
      const profile = await sampleColor(
        webviewRef,
        circleSelection.x,
        circleSelection.y,
        seedRadius,
        registeredSensitivity
      );
      if (!profile) {
        setError(t("ballSeed.error_profile"));
        return;
      }
      const selection = buildCircling2Selection(
        anchor,
        circleSelection,
        frame.width,
        frame.height,
        profile
      );
      const nextSelections = [
        ...selections.filter(
          (item) => item.sectionIndex !== selection.sectionIndex
        ),
        selection,
      ].sort((a, b) => a.sectionIndex - b.sectionIndex);
      setSelections(nextSelections);
      if (isFinalAnchor) {
        startProcessing(nextSelections);
      } else {
        setAnchorIndex((index) => index + 1);
      }
    } catch {
      setError(t("ballSeed.error_profile"));
    } finally {
      setProfiling(false);
    }
  }

  function goToPreviousSection() {
    if (anchorIndex === 0) return;
    setAnchorIndex((index) => Math.max(0, index - 1));
  }

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />

      <View style={styles.header}>
        <Pressable onPress={() => router.back()}>
          <Text style={styles.backTxt}>{t("ballSeed.back")}</Text>
        </Pressable>
        <Text style={styles.title}>{t("ballSeed.title")}</Text>
      </View>

      {/* Vision engine, parked offscreen. It only builds the appearance
          profile for the confirmed circle; the editor uses the plain image. */}
      <View pointerEvents="none" style={styles.engineHost}>
        <WebView
          ref={webviewRef}
          source={{ html: VISION_ENGINE_HTML }}
          style={styles.engineWebView}
          onMessage={onWebViewMsg}
          javaScriptEnabled
        />
      </View>

      <ScrollView
        style={styles.content}
        contentContainerStyle={styles.contentContainer}
        contentInsetAdjustmentBehavior="never"
        automaticallyAdjustContentInsets={false}
      >
        <Text style={styles.subtitle}>{t("ballSeed.subtitle")}</Text>

        <View style={styles.frameControls}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("ballSeed.previous_section")}
            disabled={anchorIndex === 0 || profiling}
            onPress={goToPreviousSection}
            style={[
              styles.frameControlBtn,
              (anchorIndex === 0 || profiling) &&
                styles.frameControlBtnDisabled,
            ]}
          >
            <Text style={styles.frameControlTxt}>−</Text>
          </Pressable>
          <View style={styles.sectionLabel}>
            <Text style={styles.sectionProgressTxt}>
              {t("ballSeed.section_progress", {
                current: anchorIndex + 1,
                total: anchors.length,
              })}
            </Text>
            <Text style={styles.frameTimeTxt}>
              {t("ballSeed.frame_time", {
                seconds: (selectedFrameTimeMs / 1000).toFixed(1),
              })}
            </Text>
          </View>
          <View style={styles.frameControlSpacer} />
        </View>

        {anchors.length === 0 && (
          <Text style={styles.error}>{t("ballSeed.error_load")}</Text>
        )}

        {error && <Text style={styles.error}>{error}</Text>}

        {!frame && !error && anchors.length > 0 && (
          <View style={styles.loadingWrap}>
            <ActivityIndicator color="#4fc3f7" size="large" />
            <Text style={styles.loadingTxt}>{t("ballSeed.loading")}</Text>
          </View>
        )}

        {frame && (
          <>
            <View style={styles.zoomControls}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("record.zoom_out")}
                disabled={zoomLevel <= MIN_BALL_CIRCLE_ZOOM}
                onPress={() => adjustZoom(-1)}
                style={[
                  styles.zoomBtn,
                  zoomLevel <= MIN_BALL_CIRCLE_ZOOM &&
                    styles.zoomBtnDisabled,
                ]}
              >
                <Text style={styles.zoomBtnText}>−</Text>
              </Pressable>
              <Text style={styles.zoomLabel}>
                {t("record.zoom_label", { factor: zoomLevel.toFixed(0) })}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("record.zoom_in")}
                disabled={zoomLevel >= MAX_BALL_CIRCLE_ZOOM}
                onPress={() => adjustZoom(1)}
                style={[
                  styles.zoomBtn,
                  zoomLevel >= MAX_BALL_CIRCLE_ZOOM &&
                    styles.zoomBtnDisabled,
                ]}
              >
                <Text style={styles.zoomBtnText}>+</Text>
              </Pressable>
            </View>

            <View
              style={[
                styles.viewer,
                { width: frameCanvasWidth, height: frameCanvasHeight },
              ]}
            >
              <Pressable
                onPress={(event) =>
                  handleFrameTap(
                    event.nativeEvent.locationX,
                    event.nativeEvent.locationY
                  )
                }
                style={[
                  styles.frameCanvas,
                  { width: frameCanvasWidth, height: frameCanvasHeight },
                ]}
                {...canvasPanResponder.panHandlers}
              >
                <Image
                  source={{ uri: frame.uri }}
                  resizeMode="stretch"
                  style={[
                    styles.frameImage,
                    {
                      left: viewportTransform.left,
                      top: viewportTransform.top,
                      width: viewportTransform.renderedWidth,
                      height: viewportTransform.renderedHeight,
                    },
                  ]}
                />
                {circleSelection && validSeedCircle && (
                  <View
                    accessibilityLabel={t(
                      "ballRegister.circle_accessibility"
                    )}
                    style={[
                      styles.seedCircle,
                      {
                        width: seedRadius * 2 * displayScale,
                        height: seedRadius * 2 * displayScale,
                        borderRadius: seedRadius * displayScale,
                        left:
                          viewportTransform.left +
                          (circleSelection.x - seedRadius) * displayScale,
                        top:
                          viewportTransform.top +
                          (circleSelection.y - seedRadius) * displayScale,
                      },
                    ]}
                    {...circlePanResponder.panHandlers}
                  />
                )}
                {snappedCircle && canSnap && (
                  <View
                    pointerEvents="none"
                    accessibilityLabel={t("ballSeed.snapped_accessibility")}
                    style={[
                      styles.snappedCircle,
                      {
                        width: snappedCircle.radius * 2 * displayScale,
                        height: snappedCircle.radius * 2 * displayScale,
                        borderRadius: snappedCircle.radius * displayScale,
                        left:
                          viewportTransform.left +
                          (snappedCircle.x - snappedCircle.radius) *
                            displayScale,
                        top:
                          viewportTransform.top +
                          (snappedCircle.y - snappedCircle.radius) *
                            displayScale,
                      },
                    ]}
                  />
                )}
              </Pressable>
            </View>

            <View
              style={[
                styles.edgeFitPanel,
                !edgeFitCurrent && styles.edgeFitStale,
              ]}
            >
              <View style={styles.edgeFitHeader}>
                <Text style={styles.edgeFitLabel}>
                  {t("ballSeed.edge_fit_label")}
                </Text>
                <Text
                  style={[
                    styles.edgeFitValue,
                    { color: EDGE_FIT_COLORS[edgeFitLevel] },
                  ]}
                >
                  {edgeFit
                    ? t("ballSeed.edge_fit_value", {
                        percent: fmtInt(edgeFit.fit.drawnFit * 100),
                      })
                    : "–"}
                </Text>
              </View>
              <View style={styles.edgeFitTrack}>
                <View
                  style={[
                    styles.edgeFitFill,
                    {
                      width: `${Math.round(
                        Math.max(0, Math.min(1, edgeFit?.fit.drawnFit ?? 0)) *
                          100
                      )}%`,
                      backgroundColor: EDGE_FIT_COLORS[edgeFitLevel],
                    },
                  ]}
                />
              </View>
              <Text style={styles.edgeFitHint}>{edgeFitMessage}</Text>
              <Pressable
                accessibilityRole="button"
                onPress={snapToEdge}
                disabled={!canSnap || profiling}
                style={[
                  styles.snapBtn,
                  (!canSnap || profiling) && styles.snapBtnDisabled,
                ]}
              >
                <Text style={styles.snapBtnText}>
                  {t("ballSeed.snap_edge")}
                </Text>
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
                  onPress={() =>
                    nudgeCircle(0, -BALL_CIRCLE_NUDGE_DISPLAY_PX)
                  }
                  style={styles.moveBtn}
                >
                  <Text style={styles.moveBtnText}>↑</Text>
                </Pressable>
                <View style={styles.moveMiddleRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("ballRegister.circle_left")}
                    onPress={() =>
                      nudgeCircle(-BALL_CIRCLE_NUDGE_DISPLAY_PX, 0)
                    }
                    style={styles.moveBtn}
                  >
                    <Text style={styles.moveBtnText}>←</Text>
                  </Pressable>
                  <View style={styles.movePadCenter}>
                    <View style={styles.movePadDot} />
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("ballRegister.circle_right")}
                    onPress={() =>
                      nudgeCircle(BALL_CIRCLE_NUDGE_DISPLAY_PX, 0)
                    }
                    style={styles.moveBtn}
                  >
                    <Text style={styles.moveBtnText}>→</Text>
                  </Pressable>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("ballRegister.circle_down")}
                  onPress={() =>
                    nudgeCircle(0, BALL_CIRCLE_NUDGE_DISPLAY_PX)
                  }
                  style={styles.moveBtn}
                >
                  <Text style={styles.moveBtnText}>↓</Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.sizeControls}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("ballRegister.circle_smaller")}
                onPress={() => adjustCircleSize(-1)}
                style={styles.sizeBtn}
              >
                <Text style={styles.sizeBtnText}>−</Text>
              </Pressable>
              <View style={styles.sizeReadout}>
                <Text style={styles.sizeLabel}>
                  {t("ballRegister.circle_size")}
                </Text>
                <Text style={styles.sizeValue}>
                  {t("ballRegister.circle_size_value", {
                    pixels: Math.round(seedRadius * 2),
                  })}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("ballRegister.circle_larger")}
                onPress={() => adjustCircleSize(1)}
                style={styles.sizeBtn}
              >
                <Text style={styles.sizeBtnText}>+</Text>
              </Pressable>
            </View>

            <View style={styles.sizeDragRow}>
              <BallSizeSlider
                value={seedRadius * 2}
                maximum={MAX_BALL_DIAMETER_PX}
                accessibilityLabel={t("ballRegister.circle_drag_size")}
                onChange={applySizeSlider}
              />
            </View>

            <Pressable
              accessibilityRole="button"
              onPress={confirmSection}
              disabled={!canSubmit}
              style={[styles.nextBtn, !canSubmit && styles.nextBtnDisabled]}
            >
              {profiling ? (
                <ActivityIndicator color="#08111d" />
              ) : (
                <Text style={styles.nextTxt}>
                  {isFinalAnchor
                    ? t("ballSeed.use_circle")
                    : t("ballSeed.next_section")}
                </Text>
              )}
            </Pressable>
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#0a0e17",
    paddingTop: 56,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  backTxt: {
    color: "#4fc3f7",
    fontSize: 14,
    fontWeight: "600",
  },
  title: {
    color: "#e8f0fe",
    fontSize: 20,
    fontWeight: "800",
  },
  content: {
    flex: 1,
  },
  contentContainer: {
    paddingBottom: 24,
  },
  subtitle: {
    color: "#8ca0bd",
    fontSize: 14,
    lineHeight: 20,
    paddingHorizontal: 16,
    marginBottom: 8,
  },
  frameControls: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    marginBottom: 10,
  },
  frameControlBtn: {
    width: 36,
    height: 32,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#2e5f83",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#0f1926",
  },
  frameControlBtnDisabled: {
    opacity: 0.35,
  },
  frameControlTxt: {
    color: "#8ed8ff",
    fontSize: 20,
    lineHeight: 22,
  },
  frameControlSpacer: {
    width: 36,
  },
  sectionLabel: {
    minWidth: 160,
    alignItems: "center",
  },
  sectionProgressTxt: {
    color: "#e8f0fe",
    fontSize: 14,
    fontWeight: "700",
  },
  frameTimeTxt: {
    minWidth: 120,
    textAlign: "center",
    color: "#c8d6e5",
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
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
  zoomControls: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 14,
    marginBottom: 10,
  },
  zoomBtn: {
    width: 48,
    height: 40,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#4fc3f7",
    backgroundColor: "#111e2e",
    alignItems: "center",
    justifyContent: "center",
  },
  zoomBtnDisabled: {
    opacity: 0.35,
  },
  zoomBtnText: {
    color: "#e8f0fe",
    fontSize: 23,
    lineHeight: 25,
    fontWeight: "600",
  },
  zoomLabel: {
    minWidth: 100,
    color: "#9eb1c8",
    fontSize: 13,
    fontWeight: "600",
    textAlign: "center",
    fontVariant: ["tabular-nums"],
  },
  loadingWrap: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 80,
  },
  loadingTxt: {
    color: "#8ca0bd",
    marginTop: 12,
  },
  error: {
    color: "#e24b4a",
    paddingHorizontal: 16,
  },
  viewer: {
    alignSelf: "center",
    borderRadius: 10,
    overflow: "hidden",
    backgroundColor: "#000",
    borderWidth: 1,
    borderColor: "#1e2d42",
  },
  frameCanvas: {
    backgroundColor: "#000",
    position: "relative",
  },
  frameImage: {
    position: "absolute",
  },
  seedCircle: {
    position: "absolute",
    borderWidth: 3,
    borderColor: "#4fc3f7",
    backgroundColor: "rgba(79, 195, 247, 0.12)",
    alignItems: "center",
    justifyContent: "center",
  },
  snappedCircle: {
    position: "absolute",
    borderWidth: 2,
    borderStyle: "dashed",
    borderColor: "#ffd54f",
  },
  edgeFitPanel: {
    marginTop: 10,
    marginHorizontal: 16,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#1e2d42",
    backgroundColor: "#0f1926",
  },
  edgeFitStale: {
    opacity: 0.6,
  },
  edgeFitHeader: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
  },
  edgeFitLabel: {
    color: "#9eb1c8",
    fontSize: 13,
    fontWeight: "600",
  },
  edgeFitValue: {
    fontSize: 16,
    fontWeight: "800",
    fontVariant: ["tabular-nums"],
  },
  edgeFitTrack: {
    height: 8,
    marginTop: 8,
    borderRadius: 4,
    overflow: "hidden",
    backgroundColor: "#1e2d42",
  },
  edgeFitFill: {
    height: 8,
    borderRadius: 4,
  },
  edgeFitHint: {
    color: "#c8d6e5",
    fontSize: 13,
    lineHeight: 18,
    marginTop: 8,
  },
  snapBtn: {
    marginTop: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#ffd54f",
    backgroundColor: "#1d1a0e",
    paddingVertical: 11,
    alignItems: "center",
  },
  snapBtnDisabled: {
    opacity: 0.35,
  },
  snapBtnText: {
    color: "#ffd54f",
    fontSize: 15,
    fontWeight: "700",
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
  nextBtn: {
    backgroundColor: "#4fc3f7",
    marginHorizontal: 16,
    marginTop: 14,
    marginBottom: 28,
    borderRadius: 10,
    paddingVertical: 15,
    alignItems: "center",
  },
  nextBtnDisabled: {
    backgroundColor: "#234054",
  },
  nextTxt: {
    color: "#08111d",
    fontSize: 16,
    fontWeight: "800",
  },
});
