import { Tabs } from "expo-router";
import { useTranslation } from "react-i18next";

export const unstable_settings = {
  initialRouteName: "index",
};

export default function TabLayout() {
  const { t } = useTranslation();
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarStyle: {
          backgroundColor: "#0a0e17",
          borderTopColor: "#1e2d42",
        },
        tabBarActiveTintColor: "#4fc3f7",
        tabBarInactiveTintColor: "#5a7a9a",
      }}
    >
      <Tabs.Screen
        name="index"
        options={{ title: t("tabs.home") }}
      />
      <Tabs.Screen
        name="record"
        options={{ title: t("tabs.record") }}
      />
      <Tabs.Screen
        name="manual"
        options={{ title: t("tabs.manual") }}
      />
    </Tabs>
  );
}
