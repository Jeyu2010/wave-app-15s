import { useState, useRef, useEffect } from "react";
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  Alert,
  ActivityIndicator,
  Platform,
} from "react-native";
import {
  CameraView,
  useCameraPermissions,
} from "expo-camera";
import * as ImagePicker from "expo-image-picker";
import { useRouter, useLocalSearchParams } from "expo-router";
import { DeviceMotion, DeviceMotionMeasurement } from "expo-sensors";
import * as FileSystem from "expo-file-system/legacy";

type MotionSample = {
  t: number; // ms relative to recording start
  ax: number; // accelerationIncludingGravity x
  ay: number;
  az: number;
  beta?: number; // rotation Euler angles, when present
  gamma?: number;
  orientation?: number;
};

type LensZoom = "0.5" | "1" | "2" | "3";

const CAMERA_CHOICES: {
  id: LensZoom;
  label: string;
  zoomFactor: number;
  iosPreviewZoom: number;
  androidPreviewZoom: number;
}[] = [
  {
    id: "0.5",
    label: "0.5x Ultra",
    zoomFactor: 0.5,
    iosPreviewZoom: 0,
    androidPreviewZoom: 0,
  },
  {
    id: "1",
    label: "1x Wide",
    zoomFactor: 1,
    iosPreviewZoom: 0,
    androidPreviewZoom: 0,
  },
  {
    id: "2",
    label: "2x Zoom",
    zoomFactor: 2,
    iosPreviewZoom: 0.28,
    androidPreviewZoom: 0.2,
  },
  {
    id: "3",
    label: "3x Zoom",
    zoomFactor: 3,
    iosPreviewZoom: 0.42,
    androidPreviewZoom: 0.3,
  },
];

function findLensForChoice(lenses: string[], zoom: LensZoom): string | undefined {
  if (zoom !== "0.5") return undefined;
  return lenses.find((lens) => lens.toLowerCase().includes("ultra"));
}

function previewZoomForChoice(choice: (typeof CAMERA_CHOICES)[number]): number {
  return Platform.OS === "android"
    ? choice.androidPreviewZoom
    : choice.iosPreviewZoom;
}

export default function RecordScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const cameraRef = useRef<CameraView>(null);
  const [permission, requestPermission] = useCameraPermissions();
  const [isRecording, setIsRecording] = useState(false);

  // null = checking, true = present, false = absent
  const [sensorsAvailable, setSensorsAvailable] = useState<boolean | null>(null);
  const [sensorsAcked, setSensorsAcked] = useState(false);

  const motionBufferRef = useRef<MotionSample[]>([]);
  const motionSubRef = useRef<{ remove: () => void } | null>(null);
  const recordStartRef = useRef<number>(0);

  const registeredBalls = params.registeredBalls as string | undefined;
  const hasBalls = !!registeredBalls;

  const [elapsedSec, setElapsedSec] = useState(0);
  const [lensZoom, setLensZoom] = useState<LensZoom>("1");
  const [availableLenses, setAvailableLenses] = useState<string[]>([]);

  const selectedCamera =
    CAMERA_CHOICES.find((choice) => choice.id === lensZoom) ??
    CAMERA_CHOICES[1];
  const selectedLens = findLensForChoice(availableLenses, lensZoom);
  const previewZoom = previewZoomForChoice(selectedCamera);

  useEffect(() => {
    if (!isRecording) {
      setElapsedSec(0);
      return;
    }
    const start = Date.now();
    setElapsedSec(0);
    const id = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - start) / 1000));
    }, 250);
    return () => clearInterval(id);
  }, [isRecording]);

  const elapsedLabel =
    Math.floor(elapsedSec / 60) +
    ":" +
    String(elapsedSec % 60).padStart(2, "0");

  useEffect(() => {
    let cancelled = false;
    DeviceMotion.isAvailableAsync()
      .then((ok) => {
        if (!cancelled) setSensorsAvailable(ok);
      })
      .catch(() => {
        if (!cancelled) setSensorsAvailable(false);
      });
    return () => {
      cancelled = true;
      // Belt-and-suspenders: stop any lingering subscription if the screen
      // unmounts mid-recording.
      motionSubRef.current?.remove();
      motionSubRef.current = null;
    };
  }, []);

  function startMotionCapture() {
    motionBufferRef.current = [];
    recordStartRef.current = Date.now();
    DeviceMotion.setUpdateInterval(20); // 50 Hz
    motionSubRef.current = DeviceMotion.addListener((d: DeviceMotionMeasurement) => {
      const a = d.accelerationIncludingGravity ?? d.acceleration;
      if (!a) return;
      motionBufferRef.current.push({
        t: Date.now() - recordStartRef.current,
        ax: a.x ?? 0,
        ay: a.y ?? 0,
        az: a.z ?? 0,
        beta: d.rotation?.beta,
        gamma: d.rotation?.gamma,
        orientation: d.orientation,
      });
    });
  }

  async function stopMotionCaptureAndPersist(): Promise<string | undefined> {
    motionSubRef.current?.remove();
    motionSubRef.current = null;
    const buf = motionBufferRef.current;
    motionBufferRef.current = [];
    if (buf.length === 0) return undefined;
    try {
      const cacheDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
      if (!cacheDir) return undefined;
      const motionUri = cacheDir + "motion-" + Date.now() + ".json";
      await FileSystem.writeAsStringAsync(motionUri, JSON.stringify(buf));
      return motionUri;
    } catch {
      return undefined;
    }
  }

  async function pickVideo() {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["videos"],
      quality: 1,
    });

    if (!result.canceled && result.assets[0]) {
      const asset = result.assets[0];
      // Some older Expo SDK / platform builds returned seconds for video
      // asset.duration. Anything < 1000 cannot be a usable recording in
      // ms (< 1 s), so we treat it as seconds.
      let durationMs: number | undefined;
      if (
        asset.duration != null &&
        isFinite(asset.duration) &&
        asset.duration > 0
      ) {
        durationMs =
          asset.duration < 1000 ? asset.duration * 1000 : asset.duration;
      }
      goToProcessing(asset.uri, undefined, durationMs);
    }
  }

  async function toggleRecording() {
    if (!cameraRef.current) return;

    if (isRecording) {
      setIsRecording(false);
      cameraRef.current.stopRecording();
    } else {
      setIsRecording(true);
      const useSensors = sensorsAvailable === true;
      if (useSensors) startMotionCapture();
      const recordStart = Date.now();
      try {
        const video = await cameraRef.current.recordAsync();
        const videoDurationMs = Date.now() - recordStart;
        const motionUri = useSensors
          ? await stopMotionCaptureAndPersist()
          : undefined;
        if (video?.uri) {
          goToProcessing(video.uri, motionUri, videoDurationMs);
        }
      } catch {
        if (useSensors) {
          motionSubRef.current?.remove();
          motionSubRef.current = null;
          motionBufferRef.current = [];
        }
        Alert.alert("Error", "Failed to record video");
      }
      setIsRecording(false);
    }
  }

  function goToProcessing(
    videoUri: string,
    motionUri?: string,
    videoDurationMs?: number
  ) {
    if (!hasBalls) {
      Alert.alert(
        "Register balls first",
        "Take a photo of each ball before recording the waves"
      );
      return;
    }

    const navParams: Record<string, string> = {
      videoUri,
      registeredBalls: registeredBalls!,
      lensZoom: String(selectedCamera.zoomFactor),
      cameraLabel: selectedCamera.label,
      previewZoom: previewZoom.toFixed(3),
    };
    if (selectedLens) navParams.selectedLens = selectedLens;
    if (motionUri) navParams.motionUri = motionUri;
    if (videoDurationMs !== undefined && videoDurationMs > 0) {
      navParams.videoDurationMs = String(Math.round(videoDurationMs));
    }

    (router as any).push({
      pathname: "/processing",
      params: navParams,
    });
  }

  function goToRegister() {
    (router as any).push({ pathname: "/ball-register" });
  }

  if (!permission) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color="#4fc3f7" />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={styles.center}>
        <Text style={styles.permText}>
          Camera access is needed to record waves
        </Text>
        <Pressable onPress={requestPermission} style={styles.permBtn}>
          <Text style={styles.permBtnTxt}>Grant access</Text>
        </Pressable>
      </View>
    );
  }

  // Sensors absent → ask user to acknowledge before recording.
  if (sensorsAvailable === false && !sensorsAcked && hasBalls) {
    return (
      <View style={styles.center}>
        <Text style={styles.setupTitle}>Tilt sensors not available</Text>
        <Text style={styles.setupDesc}>
          Motion sensors are not reachable, so the app cannot compensate
          for camera tilt. Distance and amplitude will assume the camera
          was held perfectly level.
        </Text>
        <Pressable
          onPress={() => setSensorsAcked(true)}
          style={styles.registerBtn}
        >
          <Text style={styles.registerTxt}>Continue without correction</Text>
        </Pressable>
      </View>
    );
  }

  // Show register prompt if no balls registered
  if (!hasBalls) {
    return (
      <View style={styles.center}>
        <Text style={styles.setupTitle}>Before recording</Text>
        <Text style={styles.setupDesc}>
          Take a photo of each ball so the app can recognize and track
          it automatically in the video.
        </Text>
        <Pressable onPress={goToRegister} style={styles.registerBtn}>
          <Text style={styles.registerTxt}>Register balls</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={{ flex: 1 }}>
        <CameraView
          key={(selectedLens ?? "default") + "-" + previewZoom}
          ref={cameraRef}
          style={StyleSheet.absoluteFill}
          mode="video"
          facing="back"
          selectedLens={selectedLens}
          zoom={previewZoom}
          onAvailableLensesChanged={(event) => {
            setAvailableLenses(event.lenses);
          }}
          onCameraReady={async () => {
            const lenses = await cameraRef.current?.getAvailableLensesAsync();
            if (lenses && lenses.length > 0) setAvailableLenses(lenses);
          }}
        />

        <View style={styles.topBar}>
          <Text style={styles.instruction}>
            {isRecording
              ? "Recording... tap stop when done"
              : "Balls are in the water — record the waves"}
          </Text>
          <Text style={styles.ballCount}>
            {JSON.parse(registeredBalls).length} ball(s) registered
          </Text>

          {!isRecording && (
            <>
              <View style={styles.lensRow}>
                <Text style={styles.lensLabel}>Camera:</Text>
                {CAMERA_CHOICES.map((choice) => {
                  const selected = lensZoom === choice.id;
                  return (
                    <Pressable
                      key={choice.id}
                      onPress={() => setLensZoom(choice.id)}
                      style={[
                        styles.lensBtn,
                        selected && styles.lensBtnSelected,
                      ]}
                    >
                      <Text
                        style={[
                          styles.lensBtnTxt,
                          selected && styles.lensBtnTxtSelected,
                        ]}
                      >
                        {choice.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text style={styles.cameraHint}>
                {selectedLens
                  ? "Using " + selectedLens
                  : "Using default back camera"}
              </Text>
            </>
          )}
        </View>

        <View style={{ flex: 1 }} />

        <View style={styles.bottomBar}>
          <Pressable onPress={pickVideo} style={styles.sideBtn}>
            <Text style={styles.sideBtnTxt}>Gallery</Text>
          </Pressable>

          <Pressable
            onPress={toggleRecording}
            style={[
              styles.recordBtn,
              isRecording && styles.recordBtnActive,
            ]}
          >
            <View
              style={[
                styles.recordInner,
                isRecording && styles.recordInnerActive,
              ]}
            />
          </Pressable>

          <View style={styles.sideBtn}>
            {isRecording && (
              <>
                <Text style={styles.recDot}>● REC</Text>
                <Text style={styles.recTime}>{elapsedLabel}</Text>
              </>
            )}
          </View>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#000" },
  center: {
    flex: 1,
    backgroundColor: "#0a0e17",
    alignItems: "center",
    justifyContent: "center",
    padding: 32,
  },
  setupTitle: {
    fontSize: 22,
    fontWeight: "700",
    color: "#e8f0fe",
    marginBottom: 8,
  },
  setupDesc: {
    fontSize: 14,
    color: "#7a8ba3",
    textAlign: "center",
    lineHeight: 20,
    marginBottom: 24,
  },
  registerBtn: {
    backgroundColor: "#4fc3f7",
    borderRadius: 10,
    paddingVertical: 14,
    paddingHorizontal: 32,
  },
  registerTxt: {
    color: "#0a0e17",
    fontSize: 16,
    fontWeight: "700",
  },
  topBar: {
    paddingTop: 60,
    paddingHorizontal: 20,
    paddingBottom: 12,
    backgroundColor: "rgba(0,0,0,0.4)",
    alignItems: "center",
  },
  instruction: {
    color: "#fff",
    fontSize: 14,
    textAlign: "center",
  },
  ballCount: {
    color: "#4fc3f7",
    fontSize: 12,
    marginTop: 4,
  },
  lensRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 10,
  },
  lensLabel: {
    color: "#7a8ba3",
    fontSize: 12,
    marginRight: 4,
  },
  lensBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "#1e2d42",
    backgroundColor: "rgba(0,0,0,0.4)",
  },
  lensBtnSelected: {
    backgroundColor: "#4fc3f7",
    borderColor: "#4fc3f7",
  },
  lensBtnTxt: {
    color: "#c8d6e5",
    fontSize: 12,
    fontWeight: "600",
  },
  lensBtnTxtSelected: {
    color: "#0a0e17",
  },
  cameraHint: {
    color: "#7a8ba3",
    fontSize: 11,
    marginTop: 6,
  },
  bottomBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-around",
    paddingBottom: 40,
    paddingTop: 20,
    backgroundColor: "rgba(0,0,0,0.4)",
  },
  sideBtn: { width: 70, alignItems: "center" },
  sideBtnTxt: { color: "#fff", fontSize: 13 },
  recordBtn: {
    width: 72,
    height: 72,
    borderRadius: 36,
    borderWidth: 4,
    borderColor: "#fff",
    alignItems: "center",
    justifyContent: "center",
  },
  recordBtnActive: { borderColor: "#e24b4a" },
  recordInner: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: "#e24b4a",
  },
  recordInnerActive: {
    width: 28,
    height: 28,
    borderRadius: 4,
    backgroundColor: "#e24b4a",
  },
  recDot: { color: "#e24b4a", fontSize: 13, fontWeight: "700" },
  recTime: {
    color: "#fff",
    fontSize: 13,
    fontWeight: "600",
    marginTop: 2,
    fontVariant: ["tabular-nums"],
  },
  permText: {
    color: "#c8d6e5",
    fontSize: 16,
    textAlign: "center",
    marginBottom: 20,
  },
  permBtn: {
    backgroundColor: "#4fc3f7",
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 28,
  },
  permBtnTxt: { color: "#0a0e17", fontSize: 15, fontWeight: "700" },
});
