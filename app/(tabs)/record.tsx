import { useState, useRef, useEffect } from "react";
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  Alert,
  ActivityIndicator,
  Linking,
} from "react-native";
import {
  CameraView,
  useCameraPermissions,
} from "expo-camera";
import { useRouter, useLocalSearchParams } from "expo-router";
import { DeviceMotion, DeviceMotionMeasurement } from "expo-sensors";
import * as FileSystem from "expo-file-system/legacy";
import { useTranslation } from "react-i18next";

type MotionSample = {
  t: number; // ms relative to recording start
  ax: number; // accelerationIncludingGravity x
  ay: number;
  az: number;
  beta?: number; // rotation Euler angles, when present
  gamma?: number;
  orientation?: number;
};

export default function RecordScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const { t } = useTranslation();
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
        Alert.alert(t("record.error_record_title"), t("record.error_record_msg"));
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
        t("record.register_first_title"),
        t("record.register_first_msg")
      );
      return;
    }

    const navParams: Record<string, string> = {
      videoUri,
      registeredBalls: registeredBalls!,
    };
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
    if (permission.canAskAgain === false) {
      return (
        <View style={styles.center}>
          <Text style={styles.permText}>{t("record.perm_off_title")}</Text>
          <Text style={styles.permSubText}>
            {t("record.perm_off_sub")}
          </Text>
          <Pressable
            onPress={() => Linking.openSettings()}
            style={styles.permBtn}
          >
            <Text style={styles.permBtnTxt}>{t("record.perm_open_settings")}</Text>
          </Pressable>
        </View>
      );
    }
    return (
      <View style={styles.center}>
        <Text style={styles.permText}>
          {t("record.perm_needed_title")}
        </Text>
        <Text style={styles.permSubText}>
          {t("record.perm_needed_sub")}
        </Text>
        <Pressable onPress={requestPermission} style={styles.permBtn}>
          <Text style={styles.permBtnTxt}>{t("record.perm_continue")}</Text>
        </Pressable>
      </View>
    );
  }

  // Sensors absent → ask user to acknowledge before recording.
  if (sensorsAvailable === false && !sensorsAcked && hasBalls) {
    return (
      <View style={styles.center}>
        <Text style={styles.setupTitle}>{t("record.sensors_unavailable_title")}</Text>
        <Text style={styles.setupDesc}>
          {t("record.sensors_unavailable_desc")}
        </Text>
        <Pressable
          onPress={() => setSensorsAcked(true)}
          style={styles.registerBtn}
        >
          <Text style={styles.registerTxt}>{t("record.sensors_continue")}</Text>
        </Pressable>
      </View>
    );
  }

  // Show register prompt if no balls registered
  if (!hasBalls) {
    return (
      <View style={styles.center}>
        <Text style={styles.setupTitle}>{t("record.before_recording_title")}</Text>
        <Text style={styles.setupDesc}>
          {t("record.before_recording_desc")}
        </Text>
        <Pressable onPress={goToRegister} style={styles.registerBtn}>
          <Text style={styles.registerTxt}>{t("record.register_ball_btn")}</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={{ flex: 1 }}>
        <CameraView
          ref={cameraRef}
          style={StyleSheet.absoluteFill}
          mode="video"
          facing="back"
          mute={true}
        />

        <View style={styles.topBar}>
          <Text style={styles.instruction}>
            {isRecording
              ? t("record.recording_active")
              : t("record.recording_ready")}
          </Text>
          <Text style={styles.ballCount}>{t("record.ball_registered")}</Text>
        </View>

        <View style={{ flex: 1 }} />

        <View style={styles.bottomBar}>
          <View style={styles.sideBtn} />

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
                <Text style={styles.recDot}>{t("record.rec_indicator")}</Text>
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
  bottomBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-around",
    paddingBottom: 40,
    paddingTop: 20,
    backgroundColor: "rgba(0,0,0,0.4)",
  },
  sideBtn: { width: 70, alignItems: "center" },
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
    marginBottom: 8,
  },
  permSubText: {
    color: "#8a9ab0",
    fontSize: 13,
    textAlign: "center",
    marginBottom: 20,
    paddingHorizontal: 24,
  },
  permBtn: {
    backgroundColor: "#4fc3f7",
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 28,
  },
  permBtnTxt: { color: "#0a0e17", fontSize: 15, fontWeight: "700" },
});
