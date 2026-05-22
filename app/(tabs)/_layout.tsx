import { Tabs } from "expo-router";

export default function TabLayout() {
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
        options={{ title: "Manual" }}
      />
      <Tabs.Screen
        name="record"
        options={{ title: "Record" }}
      />
      <Tabs.Screen
        name="record2"
        options={{ title: "Record (YOLO)", href: null }}
      />
    </Tabs>
  );
}
