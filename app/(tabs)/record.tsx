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
import { CameraView, useCameraPermissions } from "expo-camera";
import { useRouter, useLocalSearchParams } from "expo-router";
import { DeviceMotion } from "expo-sensors";
import type { DeviceMotionMeasurement } from "expo-sensors";
import * as FileSystem from "expo-file-system/legacy";
import { useTranslation } from "react-i18next";
import {
  MAX_ANALYZED_DURATION_SEC,
  MIN_RECORDING_DURATION_SEC,
  WATER_ROI_WIDTH_RATIO,
  isRecordingLongEnough,
  measurementScheduleAt,
} from "../../constants/measurement";
import {
  CameraCaptureMetadata,
  getCameraZoomInfo,
} from "../../lib/cameraZoom";
import {
  MIN_RECORDING_ZOOM_FACTOR,
  RECORDING_ZOOM_FACTOR_STEP,
  selectableMaximumZoomFactor,
} from "../../lib/zoomCalibration";
import { deleteLocalFilesQuietly } from "../../lib/fileCleanup";
import {
  isWaveDepthCaptureViewAvailable,
  WaveDepthCaptureView,
  WaveDepthCameraReadyEvent,
  WaveDepthCaptureErrorEvent,
  WaveDepthRecordingFinishedEvent,
} from "../../lib/waveDepthCapture";

type FallbackMotionSample = {
  t: number;
  ax: number;
  ay: number;
  az: number;
  beta?: number;
  gamma?: number;
  orientation?: number;
};

export default function RecordScreen() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const { t } = useTranslation();
  const fallbackCameraRef = useRef<CameraView>(null);
  const [permission, requestPermission] = useCameraPermissions();
  const [isRecording, setIsRecording] = useState(false);
  const [captureRequested, setCaptureRequested] = useState(false);
  const [captureStarting, setCaptureStarting] = useState(false);
  const [captureStopping, setCaptureStopping] = useState(false);
  const [recordingZoomFactor, setRecordingZoomFactor] = useState(1);
  const [deviceMaximumZoomFactor, setDeviceMaximumZoomFactor] = useState(1);

  // null = checking, true = present, false = absent
  const [sensorsAvailable, setSensorsAvailable] = useState<boolean | null>(null);
  const [sensorsAcked, setSensorsAcked] = useState(false);

  const recordStartRef = useRef<number>(0);
  const fallbackMotionBufferRef = useRef<FallbackMotionSample[]>([]);
  const fallbackMotionSubRef = useRef<{ remove: () => void } | null>(null);

  const registeredBalls = params.registeredBalls as string | undefined;
  const hasBalls = !!registeredBalls;

  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!isRecording) {
      setElapsedSec(0);
      return;
    }
    const start = recordStartRef.current || Date.now();
    const updateElapsed = () => {
      setElapsedSec(Math.floor((Date.now() - start) / 1000));
    };
    updateElapsed();
    const id = setInterval(() => {
      updateElapsed();
    }, 250);
    return () => clearInterval(id);
  }, [isRecording]);

  const elapsedLabel =
    Math.floor(elapsedSec / 60) +
    ":" +
    String(elapsedSec % 60).padStart(2, "0");
  const recordingPhase = measurementScheduleAt(elapsedSec);

  const selectableZoomMaximum = selectableMaximumZoomFactor(
    deviceMaximumZoomFactor
  );
  const captureBusy = isRecording || captureStarting || captureStopping;

  function changeZoom(delta: number) {
    if (captureBusy) return;
    setRecordingZoomFactor((current) =>
      Math.max(
        MIN_RECORDING_ZOOM_FACTOR,
        Math.min(
          selectableZoomMaximum,
          Math.round((current + delta) / RECORDING_ZOOM_FACTOR_STEP) *
            RECORDING_ZOOM_FACTOR_STEP
        )
      )
    );
  }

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
      fallbackMotionSubRef.current?.remove();
      fallbackMotionSubRef.current = null;
      fallbackMotionBufferRef.current = [];
    };
  }, []);

  function startFallbackMotionCapture() {
    fallbackMotionBufferRef.current = [];
    DeviceMotion.setUpdateInterval(20);
    fallbackMotionSubRef.current = DeviceMotion.addListener(
      (measurement: DeviceMotionMeasurement) => {
        const acceleration =
          measurement.accelerationIncludingGravity ?? measurement.acceleration;
        if (!acceleration) return;
        fallbackMotionBufferRef.current.push({
          t: Date.now() - recordStartRef.current,
          ax: acceleration.x ?? 0,
          ay: acceleration.y ?? 0,
          az: acceleration.z ?? 0,
          beta: measurement.rotation?.beta,
          gamma: measurement.rotation?.gamma,
          orientation: measurement.orientation,
        });
      }
    );
  }

  async function stopFallbackMotionCapture(): Promise<string | undefined> {
    fallbackMotionSubRef.current?.remove();
    fallbackMotionSubRef.current = null;
    const samples = fallbackMotionBufferRef.current;
    fallbackMotionBufferRef.current = [];
    if (samples.length === 0) return undefined;
    try {
      const directory =
        FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
      if (!directory) return undefined;
      const motionUri = directory + "motion-" + Date.now() + ".json";
      await FileSystem.writeAsStringAsync(motionUri, JSON.stringify(samples));
      return motionUri;
    } catch {
      return undefined;
    }
  }

  function resetCaptureState() {
    setCaptureRequested(false);
    setCaptureStarting(false);
    setCaptureStopping(false);
    setIsRecording(false);
  }

  function finishRecording(
    uri: string | undefined,
    durationMs: number,
    motionUri?: string,
    cameraZoomFactor: number = 1,
    captureMetadata?: CameraCaptureMetadata
  ) {
    resetCaptureState();

    if (!uri) {
      void deleteLocalFilesQuietly([motionUri]);
      Alert.alert(t("record.error_record_title"), t("record.error_record_msg"));
      return;
    }
    if (!isRecordingLongEnough(durationMs)) {
      Alert.alert(
        t("record.recording_too_short_title"),
        t("record.recording_too_short_msg", {
          seconds: MIN_RECORDING_DURATION_SEC,
        })
      );
      void deleteLocalFilesQuietly([uri, motionUri]);
      return;
    }
    goToBallSeed(
      uri,
      motionUri,
      durationMs,
      cameraZoomFactor,
      captureMetadata
    );
  }

  async function toggleFallbackRecording() {
    const camera = fallbackCameraRef.current;
    if (!camera) return;

    if (isRecording) {
      setCaptureStopping(true);
      camera.stopRecording();
      return;
    }

    setCaptureStarting(true);
    recordStartRef.current = Date.now();
    const useSensors = sensorsAvailable === true;
    if (useSensors) startFallbackMotionCapture();
    setIsRecording(true);
    setCaptureStarting(false);

    try {
      const video = await camera.recordAsync({
        maxDuration: MAX_ANALYZED_DURATION_SEC,
      });
      const durationMs = Date.now() - recordStartRef.current;
      const motionUri = useSensors
        ? await stopFallbackMotionCapture()
        : undefined;
      finishRecording(video?.uri, durationMs, motionUri, 1);
    } catch {
      fallbackMotionSubRef.current?.remove();
      fallbackMotionSubRef.current = null;
      fallbackMotionBufferRef.current = [];
      resetCaptureState();
      Alert.alert(t("record.error_record_title"), t("record.error_record_msg"));
    }
  }

  async function toggleRecording() {
    if (!isWaveDepthCaptureViewAvailable || !WaveDepthCaptureView) {
      await toggleFallbackRecording();
      return;
    }
    if (isRecording) {
      setCaptureStopping(true);
      setCaptureRequested(false);
    } else {
      try {
        const zoomInfo = await getCameraZoomInfo();
        setDeviceMaximumZoomFactor(zoomInfo.maximumZoomFactor);
        if (
          recordingZoomFactor > 1 &&
          zoomInfo.maximumZoomFactor <= 1
        ) {
          Alert.alert(
            t("record.zoom_unavailable_title"),
            t("record.zoom_unavailable_msg")
          );
          return;
        }
      } catch {
        if (recordingZoomFactor > 1) {
          Alert.alert(
            t("record.zoom_unavailable_title"),
            t("record.zoom_unavailable_msg")
          );
          return;
        }
      }
      setCaptureStarting(true);
      setCaptureRequested(true);
    }
  }

  function handleCameraReady(event: {
    nativeEvent: WaveDepthCameraReadyEvent;
  }) {
    const maximumZoomFactor = selectableMaximumZoomFactor(
      event.nativeEvent.maximumZoomFactor
    );
    setDeviceMaximumZoomFactor(maximumZoomFactor);
    setRecordingZoomFactor((current) =>
      Math.min(current, maximumZoomFactor)
    );
  }

  function handleRecordingStarted() {
    recordStartRef.current = Date.now();
    setCaptureStarting(false);
    setCaptureStopping(false);
    setIsRecording(true);
  }

  function handleCaptureError(event: {
    nativeEvent: WaveDepthCaptureErrorEvent;
  }) {
    resetCaptureState();
    Alert.alert(
      t("record.error_record_title"),
      event.nativeEvent.message || t("record.error_record_msg")
    );
  }

  function handleRecordingFinished(event: {
    nativeEvent: WaveDepthRecordingFinishedEvent;
  }) {
    const { uri, motionUri, captureMetadata } = event.nativeEvent;
    const videoDurationMs = Number(event.nativeEvent.durationMs);
    finishRecording(
      uri,
      videoDurationMs,
      motionUri,
      captureMetadata?.zoomFactor ?? recordingZoomFactor,
      captureMetadata
    );
  }

  function goToBallSeed(
    videoUri: string,
    motionUri?: string,
    videoDurationMs?: number,
    cameraZoomFactor?: number,
    captureMetadata?: CameraCaptureMetadata
  ) {
    if (!hasBalls) {
      Alert.alert(
        t("record.register_first_title"),
        t("record.register_first_msg")
      );
      void deleteLocalFilesQuietly([videoUri, motionUri]);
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
    if (cameraZoomFactor !== undefined) {
      navParams.cameraZoomFactor = cameraZoomFactor.toFixed(4);
    }
    if (captureMetadata) {
      navParams.cameraMetadata = JSON.stringify(captureMetadata);
    }

    (router as any).push({
      pathname: "/ball-seed",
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
        {isWaveDepthCaptureViewAvailable && WaveDepthCaptureView ? (
          <WaveDepthCaptureView
            style={StyleSheet.absoluteFill}
            zoomFactor={recordingZoomFactor}
            maximumDurationSec={MAX_ANALYZED_DURATION_SEC}
            recordingRequested={captureRequested}
            onCameraReady={handleCameraReady}
            onRecordingStarted={handleRecordingStarted}
            onRecordingFinished={handleRecordingFinished}
            onCaptureError={handleCaptureError}
          />
        ) : (
          <CameraView
            ref={fallbackCameraRef}
            style={StyleSheet.absoluteFill}
            mode="video"
            facing="back"
            mute
            videoQuality="1080p"
            videoStabilizationMode="off"
            zoom={0}
            onMountError={(error) =>
              handleCaptureError({ nativeEvent: error })
            }
          />
        )}

        {/* Water-measurement guide. The real ROI is centred on the Circling2
            anchor, which is only chosen after recording, so this shows the
            same size and 2x2 split at frame centre: keep the ball in here and
            the four water cells will have clean water around it. */}
        <View pointerEvents="none" style={styles.waterGuideLayer}>
          <View style={styles.waterGuide}>
            <View style={styles.waterGuideRow}>
              <View style={[styles.waterGuideCell, styles.waterGuideCellRight]} />
              <View style={styles.waterGuideCell} />
            </View>
            <View style={[styles.waterGuideRow, styles.waterGuideRowBottom]}>
              <View style={[styles.waterGuideCell, styles.waterGuideCellRight]} />
              <View style={styles.waterGuideCell} />
            </View>
          </View>
        </View>

        <View style={styles.topBar}>
          <Text style={styles.instruction}>
            {isRecording
              ? recordingPhase.kind === "measurement"
                ? t("record.recording_measurement_active", {
                    number: recordingPhase.measurementIndex + 1,
                    seconds: recordingPhase.secondsRemaining,
                  })
                : t("record.recording_movement_active", {
                    seconds: recordingPhase.secondsRemaining,
                  })
              : t("record.recording_ready")}
          </Text>
          <Text style={styles.ballCount}>{t("record.ball_registered")}</Text>
        </View>

        <View style={{ flex: 1 }} />

        <View style={styles.zoomPanel}>
          <Text style={styles.zoomLabel}>
            {t("record.zoom_label", {
              factor: recordingZoomFactor.toFixed(2),
            })}
          </Text>
          <View style={styles.zoomControls}>
            <Pressable
              accessibilityLabel={t("record.zoom_out")}
              disabled={
                captureBusy ||
                recordingZoomFactor <= MIN_RECORDING_ZOOM_FACTOR
              }
              onPress={() => changeZoom(-RECORDING_ZOOM_FACTOR_STEP)}
              style={({ pressed }) => [
                styles.zoomBtn,
                (captureBusy ||
                  recordingZoomFactor <= MIN_RECORDING_ZOOM_FACTOR) &&
                  styles.zoomBtnDisabled,
                pressed && !captureBusy && styles.zoomBtnPressed,
              ]}
            >
              <Text style={styles.zoomBtnTxt}>-</Text>
            </Pressable>
            <View style={styles.zoomMeter}>
              <View
                style={[
                  styles.zoomMeterFill,
                  {
                    width:
                      Math.round(
                        selectableZoomMaximum > MIN_RECORDING_ZOOM_FACTOR
                          ? ((recordingZoomFactor - MIN_RECORDING_ZOOM_FACTOR) /
                              (selectableZoomMaximum -
                                MIN_RECORDING_ZOOM_FACTOR)) *
                              100
                          : 0
                      ) + "%" as `${number}%`,
                  },
                ]}
              />
            </View>
            <Pressable
              accessibilityLabel={t("record.zoom_in")}
              disabled={
                captureBusy || recordingZoomFactor >= selectableZoomMaximum
              }
              onPress={() => changeZoom(RECORDING_ZOOM_FACTOR_STEP)}
              style={({ pressed }) => [
                styles.zoomBtn,
                (captureBusy || recordingZoomFactor >= selectableZoomMaximum) &&
                  styles.zoomBtnDisabled,
                pressed && !captureBusy && styles.zoomBtnPressed,
              ]}
            >
              <Text style={styles.zoomBtnTxt}>+</Text>
            </Pressable>
          </View>
          <Text style={styles.zoomHint}>
            {!isWaveDepthCaptureViewAvailable
              ? t("record.zoom_requires_updated_build")
              : captureBusy
              ? t("record.zoom_locked")
              : t("record.zoom_before_recording")}
          </Text>
        </View>

        <View style={styles.bottomBar}>
          <View style={styles.sideBtn} />

          <Pressable
            onPress={toggleRecording}
            disabled={captureStarting || captureStopping}
            style={[
              styles.recordBtn,
              (isRecording || captureStopping) && styles.recordBtnActive,
              (captureStarting || captureStopping) && styles.recordBtnDisabled,
            ]}
          >
            <View
              style={[
                styles.recordInner,
                (isRecording || captureStopping) && styles.recordInnerActive,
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
  waterGuideLayer: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
  },
  waterGuide: {
    // Matches the analysis ROI: one fifth of the frame wide, square.
    width: `${WATER_ROI_WIDTH_RATIO * 100}%` as `${number}%`,
    aspectRatio: 1,
    borderWidth: 1.5,
    borderColor: "rgba(79,195,247,0.85)",
    borderRadius: 2,
  },
  waterGuideRow: {
    flex: 1,
    flexDirection: "row",
  },
  waterGuideRowBottom: {
    borderTopWidth: 1,
    borderTopColor: "rgba(79,195,247,0.55)",
  },
  waterGuideCell: {
    flex: 1,
  },
  waterGuideCellRight: {
    borderRightWidth: 1,
    borderRightColor: "rgba(79,195,247,0.55)",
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
  zoomPanel: {
    alignSelf: "center",
    width: 220,
    paddingVertical: 10,
    paddingHorizontal: 12,
    marginBottom: 12,
    backgroundColor: "rgba(0,0,0,0.62)",
    borderRadius: 8,
  },
  zoomLabel: {
    color: "#fff",
    fontSize: 13,
    fontWeight: "700",
    textAlign: "center",
  },
  zoomControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginTop: 8,
  },
  zoomBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "#4fc3f7",
    backgroundColor: "rgba(10,14,23,0.86)",
    alignItems: "center",
    justifyContent: "center",
  },
  zoomBtnDisabled: { opacity: 0.35 },
  zoomBtnPressed: { backgroundColor: "rgba(79,195,247,0.22)" },
  zoomBtnTxt: {
    color: "#fff",
    fontSize: 24,
    lineHeight: 26,
    fontWeight: "500",
  },
  zoomMeter: {
    flex: 1,
    height: 6,
    overflow: "hidden",
    borderRadius: 3,
    backgroundColor: "rgba(255,255,255,0.25)",
  },
  zoomMeterFill: {
    height: "100%",
    backgroundColor: "#4fc3f7",
  },
  zoomHint: {
    color: "#c8d6e5",
    fontSize: 11,
    textAlign: "center",
    marginTop: 7,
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
  recordBtnDisabled: { opacity: 0.7 },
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
