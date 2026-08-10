import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import * as VideoThumbnails from "expo-video-thumbnails";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import { seedFrameTimes } from "../constants/measurement";
import {
  deleteLocalFileQuietly,
  deleteLocalFilesQuietly,
} from "../lib/fileCleanup";

type SeedPoint = {
  x: number;
  y: number;
};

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
  const frameOptions = useMemo(
    () => seedFrameTimes(Number(videoDurationMs)),
    [videoDurationMs]
  );
  const [frameOptionIndex, setFrameOptionIndex] = useState(0);
  const selectedFrameTimeMs = frameOptions[frameOptionIndex] ?? frameOptions[0];

  const [frame, setFrame] = useState<{
    uri: string;
    width: number;
    height: number;
  } | null>(null);
  const [seedCenter, setSeedCenter] = useState<SeedPoint | null>(null);
  const [seedEdge, setSeedEdge] = useState<SeedPoint | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setFrame(null);
    setSeedCenter(null);
    setSeedEdge(null);
    setError(null);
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
        setFrame({
          uri: thumbnail.uri,
          width: thumbnail.width ?? 1,
          height: thumbnail.height ?? 1,
        });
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
  }, [selectedFrameTimeMs, t, videoUri]);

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

  const zoomedSize = useMemo(() => {
    if (!frame) return { width: 0, height: 0 };
    const width = viewportWidth * 3;
    return {
      width,
      height: width * (frame.height / Math.max(1, frame.width)),
    };
  }, [frame, viewportWidth]);

  function placeCirclePoint(locationX: number, locationY: number) {
    if (!frame) return;
    const x = Math.max(
      0,
      Math.min(frame.width, (locationX / zoomedSize.width) * frame.width)
    );
    const y = Math.max(
      0,
      Math.min(frame.height, (locationY / zoomedSize.height) * frame.height)
    );
    const existingRadius =
      seedCenter && seedEdge
        ? Math.hypot(seedEdge.x - seedCenter.x, seedEdge.y - seedCenter.y)
        : 0;
    if (!seedCenter || (seedEdge && existingRadius >= 2)) {
      setSeedCenter({ x, y });
      setSeedEdge(null);
    } else {
      setSeedEdge({ x, y });
    }
  }

  const seedRadius =
    seedCenter && seedEdge
      ? Math.hypot(seedEdge.x - seedCenter.x, seedEdge.y - seedCenter.y)
      : 0;
  const validSeedCircle = seedRadius >= 2;

  function continueToProcessing() {
    if (!frame || !seedCenter || !validSeedCircle) return;
    handedOffRef.current = true;
    const navParams: Record<string, string> = {
      videoUri,
      registeredBalls,
      ballSeed: JSON.stringify({
        id: 1,
        x: seedCenter.x,
        y: seedCenter.y,
        pixelDiameter: seedRadius * 2,
        frameWidth: frame.width,
        frameHeight: frame.height,
        timeMs: selectedFrameTimeMs,
        thumbnailUri: frame.uri,
      }),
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

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />

      <View style={styles.header}>
        <Pressable onPress={() => router.back()}>
          <Text style={styles.backTxt}>{t("ballSeed.back")}</Text>
        </Pressable>
        <Text style={styles.title}>{t("ballSeed.title")}</Text>
      </View>

      <Text style={styles.subtitle}>
        {t("ballSeed.subtitle")}
      </Text>

      <View style={styles.frameControls}>
        <Pressable
          accessibilityLabel={t("ballSeed.previous_frame")}
          disabled={frameOptionIndex === 0}
          onPress={() => setFrameOptionIndex((index) => Math.max(0, index - 1))}
          style={[
            styles.frameControlBtn,
            frameOptionIndex === 0 && styles.frameControlBtnDisabled,
          ]}
        >
          <Text style={styles.frameControlTxt}>−</Text>
        </Pressable>
        <Text style={styles.frameTimeTxt}>
          {t("ballSeed.frame_time", {
            seconds: (selectedFrameTimeMs / 1000).toFixed(1),
          })}
        </Text>
        <Pressable
          accessibilityLabel={t("ballSeed.next_frame")}
          disabled={frameOptionIndex >= frameOptions.length - 1}
          onPress={() =>
            setFrameOptionIndex((index) =>
              Math.min(frameOptions.length - 1, index + 1)
            )
          }
          style={[
            styles.frameControlBtn,
            frameOptionIndex >= frameOptions.length - 1 &&
              styles.frameControlBtnDisabled,
          ]}
        >
          <Text style={styles.frameControlTxt}>+</Text>
        </Pressable>
      </View>

      {error && <Text style={styles.error}>{error}</Text>}

      {!frame && !error && (
        <View style={styles.loadingWrap}>
          <ActivityIndicator color="#4fc3f7" size="large" />
          <Text style={styles.loadingTxt}>{t("ballSeed.loading")}</Text>
        </View>
      )}

      {frame && (
        <>
          <View style={styles.viewer}>
            <ScrollView bounces={false}>
              <ScrollView horizontal bounces={false}>
                <Pressable
                  onPress={(event) =>
                    placeCirclePoint(
                      event.nativeEvent.locationX,
                      event.nativeEvent.locationY
                    )
                  }
                  style={[
                    styles.zoomSurface,
                    {
                      width: zoomedSize.width,
                      height: zoomedSize.height,
                    },
                  ]}
                >
                  <Image
                    source={{ uri: frame.uri }}
                    resizeMode="stretch"
                    style={[
                      styles.frameImage,
                      {
                        width: zoomedSize.width,
                        height: zoomedSize.height,
                      },
                    ]}
                  />
                  {seedCenter && (
                    <View
                      pointerEvents="none"
                      style={[
                        styles.cursor,
                        {
                          left:
                            (seedCenter.x / Math.max(1, frame.width)) *
                              zoomedSize.width -
                            23,
                          top:
                            (seedCenter.y / Math.max(1, frame.height)) *
                              zoomedSize.height -
                            23,
                        },
                      ]}
                    >
                      <View style={styles.cursorH} />
                      <View style={styles.cursorV} />
                    </View>
                  )}
                  {seedCenter && validSeedCircle && (
                    <View
                      pointerEvents="none"
                      style={[
                        styles.seedCircle,
                        {
                          width:
                            (seedRadius * 2 * zoomedSize.width) /
                            Math.max(1, frame.width),
                          height:
                            (seedRadius * 2 * zoomedSize.height) /
                            Math.max(1, frame.height),
                          borderRadius:
                            (seedRadius * zoomedSize.width) /
                            Math.max(1, frame.width),
                          left:
                            ((seedCenter.x - seedRadius) /
                              Math.max(1, frame.width)) *
                            zoomedSize.width,
                          top:
                            ((seedCenter.y - seedRadius) /
                              Math.max(1, frame.height)) *
                            zoomedSize.height,
                        },
                      ]}
                    />
                  )}
                </Pressable>
              </ScrollView>
            </ScrollView>
          </View>

          <Pressable
            onPress={continueToProcessing}
            disabled={!validSeedCircle}
            style={[
              styles.nextBtn,
              !validSeedCircle && styles.nextBtnDisabled,
            ]}
          >
            <Text style={styles.nextTxt}>
              {validSeedCircle
                ? t("ballSeed.use_circle")
                : seedCenter
                  ? t("ballSeed.tap_edge")
                  : t("ballSeed.tap_center")}
            </Text>
          </Pressable>
        </>
      )}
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
  frameTimeTxt: {
    minWidth: 120,
    textAlign: "center",
    color: "#c8d6e5",
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  loadingWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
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
    flex: 1,
    marginHorizontal: 12,
    borderRadius: 10,
    overflow: "hidden",
    backgroundColor: "#000",
    borderWidth: 1,
    borderColor: "#1e2d42",
  },
  zoomSurface: {
    backgroundColor: "#000",
    position: "relative",
  },
  frameImage: {
    position: "absolute",
    left: 0,
    top: 0,
  },
  cursor: {
    position: "absolute",
    width: 46,
    height: 46,
    alignItems: "center",
    justifyContent: "center",
  },
  cursorH: {
    position: "absolute",
    width: 46,
    height: 3,
    backgroundColor: "#ff4d57",
  },
  cursorV: {
    position: "absolute",
    width: 3,
    height: 46,
    backgroundColor: "#ff4d57",
  },
  seedCircle: {
    position: "absolute",
    borderWidth: 3,
    borderColor: "#4fc3f7",
    backgroundColor: "rgba(79, 195, 247, 0.08)",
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
