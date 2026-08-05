import { useEffect, useMemo, useState } from "react";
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

type SeedPoint = {
  x: number;
  y: number;
};

export default function BallSeedScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const { width: viewportWidth } = useWindowDimensions();

  const videoUri = params.videoUri as string;
  const registeredBalls = params.registeredBalls as string;
  const motionUri = params.motionUri as string | undefined;
  const videoDurationMs = params.videoDurationMs as string | undefined;
  const cameraZoom = params.cameraZoom as string | undefined;

  const [frame, setFrame] = useState<{
    uri: string;
    width: number;
    height: number;
  } | null>(null);
  const [seed, setSeed] = useState<SeedPoint | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const thumbnail = await VideoThumbnails.getThumbnailAsync(videoUri, {
          time: 0,
          quality: 1,
        });
        if (cancelled) return;
        setFrame({
          uri: thumbnail.uri,
          width: thumbnail.width ?? 1,
          height: thumbnail.height ?? 1,
        });
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : "Could not load first frame");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [videoUri]);

  const zoomedSize = useMemo(() => {
    if (!frame) return { width: 0, height: 0 };
    const width = Math.max(1800, viewportWidth * 5.5);
    return {
      width,
      height: width * (frame.height / Math.max(1, frame.width)),
    };
  }, [frame, viewportWidth]);

  function moveCursor(locationX: number, locationY: number) {
    if (!frame) return;
    const x = Math.max(
      0,
      Math.min(frame.width, (locationX / zoomedSize.width) * frame.width)
    );
    const y = Math.max(
      0,
      Math.min(frame.height, (locationY / zoomedSize.height) * frame.height)
    );
    setSeed({ x, y });
  }

  function continueToProcessing() {
    if (!frame || !seed) return;
    const navParams: Record<string, string> = {
      videoUri,
      registeredBalls,
      ballSeed: JSON.stringify({
        id: 1,
        x: seed.x,
        y: seed.y,
        frameWidth: frame.width,
        frameHeight: frame.height,
      }),
    };
    if (motionUri) navParams.motionUri = motionUri;
    if (videoDurationMs) navParams.videoDurationMs = videoDurationMs;
    if (cameraZoom) navParams.cameraZoom = cameraZoom;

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
          <Text style={styles.backTxt}>← Back</Text>
        </Pressable>
        <Text style={styles.title}>Mark the ball</Text>
      </View>

      <Text style={styles.subtitle}>
        Pan around the zoomed first frame, then tap the center of the ball.
      </Text>

      {error && <Text style={styles.error}>{error}</Text>}

      {!frame && !error && (
        <View style={styles.loadingWrap}>
          <ActivityIndicator color="#4fc3f7" size="large" />
          <Text style={styles.loadingTxt}>Loading first frame</Text>
        </View>
      )}

      {frame && (
        <>
          <View style={styles.viewer}>
            <ScrollView bounces={false}>
              <ScrollView horizontal bounces={false}>
                <Pressable
                  onPress={(event) =>
                    moveCursor(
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
                  {seed && (
                    <View
                      pointerEvents="none"
                      style={[
                        styles.cursor,
                        {
                          left:
                            (seed.x / Math.max(1, frame.width)) *
                              zoomedSize.width -
                            23,
                          top:
                            (seed.y / Math.max(1, frame.height)) *
                              zoomedSize.height -
                            23,
                        },
                      ]}
                    >
                      <View style={styles.cursorH} />
                      <View style={styles.cursorV} />
                    </View>
                  )}
                </Pressable>
              </ScrollView>
            </ScrollView>
          </View>

          <Pressable
            onPress={continueToProcessing}
            disabled={!seed}
            style={[styles.nextBtn, !seed && styles.nextBtnDisabled]}
          >
            <Text style={styles.nextTxt}>
              {seed ? "Use this ball position" : "Tap the ball first"}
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
    marginBottom: 14,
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
