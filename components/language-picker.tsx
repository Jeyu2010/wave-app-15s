import { useState } from "react";
import {
  Modal,
  View,
  Text,
  Pressable,
  ScrollView,
  StyleSheet,
} from "react-native";
import { useTranslation } from "react-i18next";

import {
  SUPPORTED_LANGUAGES,
  SupportedLanguage,
  setLanguage,
} from "@/src/i18n";

export function LanguageButton() {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);

  const currentLabel =
    SUPPORTED_LANGUAGES.find((l) => l.code === i18n.language)?.label ??
    "English";

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        style={styles.btn}
        accessibilityRole="button"
      >
        <Text style={styles.btnTxt}>
          🌐 {t("home.language_btn")} · {currentLabel}
        </Text>
      </Pressable>
      <LanguagePickerModal visible={open} onClose={() => setOpen(false)} />
    </>
  );
}

function LanguagePickerModal({
  visible,
  onClose,
}: {
  visible: boolean;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();

  async function pick(code: SupportedLanguage) {
    await setLanguage(code);
    onClose();
  }

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <View style={styles.header}>
            <Text style={styles.title}>{t("home.language_picker_title")}</Text>
            <Pressable onPress={onClose} hitSlop={12} style={styles.closeBtn}>
              <Text style={styles.closeTxt}>✕</Text>
            </Pressable>
          </View>
          <ScrollView>
            {SUPPORTED_LANGUAGES.map((lang) => {
              const selected = i18n.language === lang.code;
              return (
                <Pressable
                  key={lang.code}
                  onPress={() => pick(lang.code)}
                  style={[styles.row, selected && styles.rowSelected]}
                >
                  <Text style={[styles.rowTxt, selected && styles.rowTxtSelected]}>
                    {lang.label}
                  </Text>
                  {selected && <Text style={styles.check}>✓</Text>}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  btn: {
    marginTop: 16,
    borderWidth: 1,
    borderColor: "#2e5f83",
    borderRadius: 10,
    paddingVertical: 13,
    alignItems: "center",
    backgroundColor: "#0f1926",
  },
  btnTxt: {
    color: "#8ed8ff",
    fontSize: 14,
    fontWeight: "600",
  },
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
    paddingBottom: 32,
    maxHeight: "70%",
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
    fontSize: 18,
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
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 14,
    paddingHorizontal: 14,
    borderRadius: 10,
    marginBottom: 6,
    backgroundColor: "#111e2e",
    borderWidth: 1,
    borderColor: "#1e2d42",
  },
  rowSelected: {
    borderColor: "#4fc3f7",
    backgroundColor: "#0f2638",
  },
  rowTxt: {
    color: "#c8d6e5",
    fontSize: 15,
    fontWeight: "500",
  },
  rowTxtSelected: {
    color: "#4fc3f7",
    fontWeight: "700",
  },
  check: {
    color: "#4fc3f7",
    fontSize: 16,
    fontWeight: "700",
  },
});
