import {
  Modal,
  View,
  Text,
  Pressable,
  ScrollView,
  StyleSheet,
} from "react-native";

import { useOnboarding } from "./onboarding-context";

export function OnboardingHelpButton() {
  const { visible, open } = useOnboarding();
  // Hide while the guide is already open.
  if (visible) return null;
  return (
    <Pressable
      onPress={open}
      hitSlop={10}
      style={helpStyles.btn}
      accessibilityLabel="How to use this app"
    >
      <Text style={helpStyles.txt}>?</Text>
    </Pressable>
  );
}

export function OnboardingModal() {
  const { visible, close } = useOnboarding();

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      onRequestClose={close}
    >
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <View style={styles.header}>
            <Text style={styles.title}>How to use WaveDepth</Text>
            <Pressable
              onPress={close}
              hitSlop={12}
              style={styles.closeBtn}
              accessibilityLabel="Close instructions"
            >
              <Text style={styles.closeTxt}>✕</Text>
            </Pressable>
          </View>

          <ScrollView
            style={styles.body}
            contentContainerStyle={styles.bodyContent}
            showsVerticalScrollIndicator
          >
            <Text style={styles.intro}>
              WaveDepth estimates the seabed depth profile from how ocean-wave
              amplitude changes as waves move into shallow water (wave
              shoaling). There are two ways to use it.
            </Text>

            {/* Record mode */}
            <Text style={styles.sectionTitle}>Record mode (Record tab)</Text>
            <Text style={styles.sectionDesc}>
              Film floating balls and let the app measure for you.
            </Text>

            <Step n="1" title="Register balls">
              Photograph each floating ball so the app learns its color and can
              auto-track it. Set each ball’s real diameter — it’s used as a
              ruler for distance and amplitude.
            </Step>
            <Step n="2" title="Pick lens">
              Choose the zoom you filmed at (0.5× / 1× / 2× / 3×) so distances
              scale correctly.
            </Step>
            <Step n="3" title="Record">
              Throw or place the ball where the shoaling starts — the point
              where the wave height first begins to rise. Tap the red button to
              record. Hold the phone as level and steady as you can; the motion
              sensors correct for tilt. You can also tap “Gallery” to use an
              existing video.
              {"\n\n"}
              How depth is estimated: the recording is split into 20-second
              segments. For each 20 s segment the app estimates the depth at
              wherever the ball is during that time. After 20 s pass, a new
              depth is estimated at the ball’s new location. So as the ball
              drifts shoreward you get a depth reading at each successive
              position.
            </Step>
            <Step n="4" title="Processing">
              The app tracks the ball’s up-and-down motion to measure wave
              amplitude at the ball’s distance, for each 20 s segment.
            </Step>
            <Step n="5" title="Results">
              View the estimated seabed depth profile across the ball’s path.
            </Step>

            {/* Manual mode */}
            <Text style={[styles.sectionTitle, { marginTop: 24 }]}>
              Manual mode (Manual tab)
            </Text>
            <Text style={styles.sectionDesc}>
              Enter measurements you already have.
            </Text>

            <Step n="1" title="Wave period T (s)">
              Seconds between successive wave crests.
            </Step>
            <Step n="2" title="Reference amplitude A_s (m)">
              The wave amplitude at the start of the shoaling zone.
            </Step>
            <Step n="3" title="Measurement points">
              For each point enter Distance (m) and Amplitude (m). Tap “+ Add
              point” for more; ✕ removes one.
            </Step>
            <Step n="4" title="Calculate">
              Tap “Calculate depth profile” to see the result.
            </Step>

            <Text style={[styles.sectionTitle, { marginTop: 24 }]}>Tips</Text>
            <Text style={styles.tip}>• Record in good lighting.</Text>
            <Text style={styles.tip}>
              • Use balls in a color that contrasts with the water.
            </Text>
            <Text style={styles.tip}>• Keep the phone steady.</Text>
            <Text style={styles.tip}>
              • Keep the ball in frame for the whole clip.
            </Text>
          </ScrollView>

          <Pressable onPress={close} style={styles.gotItBtn}>
            <Text style={styles.gotItTxt}>Got it</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

function Step({
  n,
  title,
  children,
}: {
  n: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <View style={styles.step}>
      <View style={styles.stepHeaderRow}>
        <View style={styles.stepBadge}>
          <Text style={styles.stepBadgeTxt}>{n}</Text>
        </View>
        <Text style={styles.stepTitle}>{title}</Text>
      </View>
      <Text style={styles.stepBody}>{children}</Text>
    </View>
  );
}

const helpStyles = StyleSheet.create({
  btn: {
    position: "absolute",
    top: 56,
    right: 16,
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "rgba(10,14,23,0.65)",
    borderWidth: 1,
    borderColor: "#4fc3f7",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 1000,
  },
  txt: {
    color: "#4fc3f7",
    fontSize: 18,
    fontWeight: "700",
  },
});

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.6)",
    justifyContent: "flex-end",
  },
  sheet: {
    backgroundColor: "#0a0e17",
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingTop: 16,
    paddingHorizontal: 20,
    paddingBottom: 24,
    maxHeight: "88%",
    borderTopWidth: 1,
    borderColor: "#1e2d42",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 12,
  },
  title: {
    fontSize: 22,
    fontWeight: "700",
    color: "#e8f0fe",
    flex: 1,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: "#2a1520",
    alignItems: "center",
    justifyContent: "center",
    marginLeft: 12,
  },
  closeTxt: {
    color: "#e24b4a",
    fontSize: 16,
    fontWeight: "700",
  },
  body: {
    flexGrow: 0,
  },
  bodyContent: {
    paddingBottom: 8,
  },
  intro: {
    fontSize: 14,
    lineHeight: 21,
    color: "#c8d6e5",
    marginBottom: 20,
  },
  sectionTitle: {
    fontSize: 17,
    fontWeight: "700",
    color: "#4fc3f7",
    marginBottom: 2,
  },
  sectionDesc: {
    fontSize: 13,
    color: "#7a8ba3",
    marginBottom: 12,
  },
  step: {
    backgroundColor: "#111e2e",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 12,
    padding: 14,
    marginBottom: 10,
  },
  stepHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    marginBottom: 6,
  },
  stepBadge: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: "#4fc3f7",
    alignItems: "center",
    justifyContent: "center",
    marginRight: 10,
  },
  stepBadgeTxt: {
    color: "#0a0e17",
    fontSize: 13,
    fontWeight: "700",
  },
  stepTitle: {
    fontSize: 15,
    fontWeight: "600",
    color: "#e8f0fe",
    flex: 1,
  },
  stepBody: {
    fontSize: 14,
    lineHeight: 21,
    color: "#c8d6e5",
  },
  tip: {
    fontSize: 14,
    lineHeight: 22,
    color: "#c8d6e5",
  },
  gotItBtn: {
    backgroundColor: "#4fc3f7",
    borderRadius: 10,
    padding: 16,
    alignItems: "center",
    marginTop: 16,
  },
  gotItTxt: {
    color: "#0a0e17",
    fontSize: 16,
    fontWeight: "700",
  },
});
