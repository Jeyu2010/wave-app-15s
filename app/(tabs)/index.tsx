import { View, Text, Pressable, ScrollView, StyleSheet, Image } from "react-native";

import { useOnboarding } from "@/components/onboarding-context";

export default function HomeScreen() {
  const { open: openHelp } = useOnboarding();

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
    >
      <Image
        source={require("@/assets/images/home-hero.png")}
        style={styles.hero}
        resizeMode="cover"
      />

      <Text style={styles.title}>WaveDepth</Text>
      <Text style={styles.tagline}>Estimate seabed depth from ocean waves</Text>

      <View style={styles.card}>
        <Text style={styles.body}>
          As ocean waves move into shallow water they slow down and their
          height changes — a process called <Text style={styles.em}>wave
          shoaling</Text>. WaveDepth measures how the wave amplitude changes
          and works backwards to estimate the <Text style={styles.em}>seabed
          depth profile</Text>.
        </Text>
      </View>

      <Text style={styles.sectionTitle}>Two ways to use it</Text>

      <View style={styles.card}>
        <Text style={styles.cardHeading}>Record</Text>
        <Text style={styles.body}>
          Film floating balls in the water and the app tracks their motion to
          measure the waves for you.
        </Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardHeading}>Manual</Text>
        <Text style={styles.body}>
          Already have measurements? Type in the wave period and amplitudes to
          get the depth profile directly.
        </Text>
      </View>

      <Pressable onPress={openHelp} style={styles.helpBtn}>
        <Text style={styles.helpBtnTxt}>How to use this app</Text>
      </Pressable>

      <View style={styles.disclaimer}>
        <Text style={styles.disclaimerTitle}>⚠ Please read</Text>
        <Text style={styles.disclaimerBody}>
          These depth readings are rough estimates and can be inaccurate. Do
          not rely on them for navigation, safety, or any real-world decisions.
          The developer accepts no responsibility for any use of these results.
        </Text>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#0a0e17",
  },
  content: {
    padding: 20,
    paddingTop: 60,
    paddingBottom: 60,
  },
  hero: {
    width: "100%",
    height: 180,
    borderRadius: 12,
    marginBottom: 20,
    backgroundColor: "#111e2e",
  },
  title: {
    fontSize: 32,
    fontWeight: "700",
    color: "#e8f0fe",
    marginBottom: 4,
  },
  tagline: {
    fontSize: 14,
    color: "#7a8ba3",
    marginBottom: 24,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: "600",
    color: "#c8d6e5",
    marginTop: 12,
    marginBottom: 10,
  },
  card: {
    backgroundColor: "#111e2e",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 12,
    padding: 16,
    marginBottom: 12,
  },
  cardHeading: {
    fontSize: 16,
    fontWeight: "700",
    color: "#4fc3f7",
    marginBottom: 6,
  },
  body: {
    fontSize: 14,
    lineHeight: 21,
    color: "#c8d6e5",
  },
  em: {
    color: "#e8f0fe",
    fontWeight: "600",
  },
  helpBtn: {
    backgroundColor: "#4fc3f7",
    borderRadius: 10,
    padding: 16,
    alignItems: "center",
    marginTop: 4,
    marginBottom: 24,
  },
  helpBtnTxt: {
    color: "#0a0e17",
    fontSize: 16,
    fontWeight: "700",
  },
  disclaimer: {
    backgroundColor: "#1f1708",
    borderWidth: 1,
    borderColor: "#ef9f27",
    borderRadius: 12,
    padding: 16,
  },
  disclaimerTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: "#ef9f27",
    marginBottom: 6,
  },
  disclaimerBody: {
    fontSize: 13,
    lineHeight: 20,
    color: "#d8c9a8",
  },
});
