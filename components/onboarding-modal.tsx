import {
  Modal,
  View,
  Text,
  Pressable,
  ScrollView,
  StyleSheet,
} from "react-native";
import { useTranslation } from "react-i18next";

import { useOnboarding } from "./onboarding-context";

export function OnboardingHelpButton() {
  const { visible, open } = useOnboarding();
  const { t } = useTranslation();
  // Hide while the guide is already open.
  if (visible) return null;
  return (
    <Pressable
      onPress={open}
      hitSlop={10}
      style={helpStyles.btn}
      accessibilityLabel={t("onboarding.help_label")}
    >
      <Text style={helpStyles.txt}>?</Text>
    </Pressable>
  );
}

export function OnboardingModal() {
  const { visible, close } = useOnboarding();
  const { t } = useTranslation();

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
            <Text style={styles.title}>{t("onboarding.title")}</Text>
            <Pressable
              onPress={close}
              hitSlop={12}
              style={styles.closeBtn}
              accessibilityLabel={t("onboarding.close_label")}
            >
              <Text style={styles.closeTxt}>✕</Text>
            </Pressable>
          </View>

          <ScrollView
            style={styles.body}
            contentContainerStyle={styles.bodyContent}
            showsVerticalScrollIndicator
          >
            <Text style={styles.intro}>{t("onboarding.intro")}</Text>

            {/* Record mode */}
            <Text style={styles.sectionTitle}>{t("onboarding.record_section_title")}</Text>
            <Text style={styles.sectionDesc}>
              {t("onboarding.record_section_desc")}
            </Text>

            <Step n="1" title={t("onboarding.record_step1_title")}>
              {t("onboarding.record_step1_body")}
            </Step>
            <Step n="2" title={t("onboarding.record_step2_title")}>
              {t("onboarding.record_step2_body")}
            </Step>
            <Step n="3" title={t("onboarding.record_step3_title")}>
              {t("onboarding.record_step3_body")}
            </Step>
            <Step n="4" title={t("onboarding.record_step4_title")}>
              {t("onboarding.record_step4_body")}
            </Step>

            {/* Manual mode */}
            <Text style={[styles.sectionTitle, { marginTop: 24 }]}>
              {t("onboarding.manual_section_title")}
            </Text>
            <Text style={styles.sectionDesc}>
              {t("onboarding.manual_section_desc")}
            </Text>

            <Step n="1" title={t("onboarding.manual_step1_title")}>
              {t("onboarding.manual_step1_body")}
            </Step>
            <Step n="2" title={t("onboarding.manual_step2_title")}>
              {t("onboarding.manual_step2_body")}
            </Step>
            <Step n="3" title={t("onboarding.manual_step3_title")}>
              {t("onboarding.manual_step3_body")}
            </Step>
            <Step n="4" title={t("onboarding.manual_step4_title")}>
              {t("onboarding.manual_step4_body")}
            </Step>

            <Text style={[styles.sectionTitle, { marginTop: 24 }]}>{t("onboarding.tips_title")}</Text>
            <Text style={styles.tip}>{t("onboarding.tip1")}</Text>
            <Text style={styles.tip}>{t("onboarding.tip2")}</Text>
            <Text style={styles.tip}>{t("onboarding.tip3")}</Text>
            <Text style={styles.tip}>{t("onboarding.tip4")}</Text>
          </ScrollView>

          <Pressable onPress={close} style={styles.gotItBtn}>
            <Text style={styles.gotItTxt}>{t("onboarding.got_it")}</Text>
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
