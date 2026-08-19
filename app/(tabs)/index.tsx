import {
  View,
  Text,
  Pressable,
  ScrollView,
  StyleSheet,
  Image,
  Linking,
} from "react-native";
import { useTranslation } from "react-i18next";

import { useOnboarding } from "@/components/onboarding-context";
import { LanguageButton } from "@/components/language-picker";
import { ShoalingDiagram } from "@/components/shoaling-diagram";

const PRIVACY_URL =
  "https://lime-allspice-cca.notion.site/Privacy-Policy-for-Wave-Shoaling-3803c2016b388042b6bef6cbdccf6736";
const SUPPORT_URL =
  "https://lime-allspice-cca.notion.site/Wave-Shoaling-Support-3453c2016b38802ea3b5fb617dfcbfb6";

const STEPS = ["step_register", "step_record", "step_mark", "step_read"];

export default function HomeScreen() {
  const { open: openHelp } = useOnboarding();
  const { t } = useTranslation();

  function openExternal(url: string) {
    Linking.openURL(url).catch(() => {});
  }

  function renderEmphasis(text: string) {
    return text.split(/(<0>.*?<\/0>)/g).map((part, index) => {
      if (part.startsWith("<0>") && part.endsWith("</0>")) {
        return (
          <Text key={index} style={styles.em}>
            {part.slice(3, -4)}
          </Text>
        );
      }
      return <Text key={index}>{part}</Text>;
    });
  }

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

      <View style={styles.eyebrowRow}>
        <View style={styles.eyebrowDot} />
        <Text style={styles.eyebrow}>{t("home.eyebrow")}</Text>
      </View>
      <Text style={styles.title}>{t("home.title")}</Text>
      <Text style={styles.tagline}>{t("home.tagline")}</Text>

      <ShoalingDiagram
        labels={[t("home.diagram_s1"), t("home.diagram_s2"), t("home.diagram_s3")]}
      />
      <Text style={styles.caption}>{renderEmphasis(t("home.diagram_caption"))}</Text>

      <Text style={styles.sectionTitle}>{t("home.physics_title")}</Text>
      <View style={styles.card}>
        <Text style={styles.body}>{renderEmphasis(t("home.physics_body"))}</Text>
      </View>

      <Text style={styles.sectionTitle}>{t("home.steps_title")}</Text>
      <View style={styles.steps}>
        {STEPS.map((step, index) => (
          <View key={step} style={styles.step}>
            <View style={styles.stepIndex}>
              <Text style={styles.stepIndexTxt}>{index + 1}</Text>
            </View>
            <View style={styles.stepText}>
              <Text style={styles.stepHeading}>{t(`home.${step}_title`)}</Text>
              <Text style={styles.stepBody}>{t(`home.${step}_body`)}</Text>
            </View>
          </View>
        ))}
      </View>

      <Text style={styles.sectionTitle}>{t("home.section_title")}</Text>
      <View style={styles.card}>
        <Text style={styles.cardHeading}>{t("home.record_heading")}</Text>
        <Text style={styles.body}>{t("home.record_body")}</Text>
      </View>
      <View style={styles.card}>
        <Text style={styles.cardHeading}>{t("home.manual_heading")}</Text>
        <Text style={styles.body}>{t("home.manual_body")}</Text>
      </View>

      <Pressable onPress={openHelp} style={styles.helpBtn}>
        <Text style={styles.helpBtnTxt}>{t("home.help_btn")}</Text>
      </Pressable>

      <View style={styles.disclaimer}>
        <Text style={styles.disclaimerTitle}>{t("home.disclaimer_title")}</Text>
        <Text style={styles.disclaimerBody}>{t("home.disclaimer_body")}</Text>
      </View>

      <View style={styles.linkRow}>
        <Pressable
          onPress={() => openExternal(PRIVACY_URL)}
          style={styles.policyLink}
          accessibilityRole="link"
        >
          <Text style={styles.policyLinkTxt}>{t("home.privacy_link")}</Text>
        </Pressable>
        <Pressable
          onPress={() => openExternal(SUPPORT_URL)}
          style={styles.policyLink}
          accessibilityRole="link"
        >
          <Text style={styles.policyLinkTxt}>{t("home.support_link")}</Text>
        </Pressable>
      </View>

      <LanguageButton />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0a0e17" },
  content: { padding: 20, paddingTop: 60, paddingBottom: 60 },
  hero: {
    width: "100%",
    height: 180,
    borderRadius: 14,
    marginBottom: 22,
    backgroundColor: "#111e2e",
  },
  eyebrowRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    marginBottom: 10,
  },
  eyebrowDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: "#4fc3f7",
  },
  eyebrow: {
    color: "#4fc3f7",
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 1.6,
  },
  title: {
    fontSize: 38,
    fontWeight: "800",
    color: "#e8f0fe",
    letterSpacing: -0.5,
    marginBottom: 6,
  },
  tagline: {
    fontSize: 15,
    lineHeight: 22,
    color: "#8ca0bd",
    marginBottom: 22,
  },
  caption: {
    fontSize: 12,
    lineHeight: 18,
    color: "#6f8faa",
    marginTop: -12,
    marginBottom: 26,
    paddingHorizontal: 2,
  },
  sectionTitle: {
    fontSize: 11,
    fontWeight: "700",
    color: "#5a7a9a",
    letterSpacing: 1.6,
    marginTop: 6,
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
  body: { fontSize: 14, lineHeight: 21, color: "#c8d6e5" },
  em: { color: "#e8f0fe", fontWeight: "700" },
  steps: {
    borderLeftWidth: 1,
    borderLeftColor: "#1e2d42",
    paddingLeft: 16,
    marginBottom: 22,
    gap: 16,
  },
  step: { flexDirection: "row", gap: 12 },
  stepIndex: {
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 1,
    borderColor: "#2e5f83",
    backgroundColor: "#0f1926",
    alignItems: "center",
    justifyContent: "center",
    marginLeft: -30,
  },
  stepIndexTxt: {
    color: "#8ed8ff",
    fontSize: 12,
    fontWeight: "800",
    fontVariant: ["tabular-nums"],
  },
  stepText: { flex: 1 },
  stepHeading: {
    color: "#e8f0fe",
    fontSize: 14,
    fontWeight: "700",
    marginBottom: 3,
  },
  stepBody: { color: "#8ca0bd", fontSize: 13, lineHeight: 19 },
  helpBtn: {
    backgroundColor: "#4fc3f7",
    borderRadius: 10,
    padding: 16,
    alignItems: "center",
    marginTop: 4,
    marginBottom: 24,
  },
  helpBtnTxt: { color: "#0a0e17", fontSize: 16, fontWeight: "700" },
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
  disclaimerBody: { fontSize: 13, lineHeight: 20, color: "#d8c9a8" },
  linkRow: { flexDirection: "row", gap: 12, marginTop: 12 },
  policyLink: {
    flex: 1,
    borderWidth: 1,
    borderColor: "#2e5f83",
    borderRadius: 10,
    paddingVertical: 13,
    alignItems: "center",
    backgroundColor: "#0f1926",
  },
  policyLinkTxt: { color: "#8ed8ff", fontSize: 14, fontWeight: "700" },
});
