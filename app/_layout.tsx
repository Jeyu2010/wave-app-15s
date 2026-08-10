import { DarkTheme, DefaultTheme, ThemeProvider } from '@react-navigation/native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import 'react-native-reanimated';
import { useTranslation } from 'react-i18next';

import '@/src/i18n';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { OnboardingProvider } from '@/components/onboarding-context';
import { OnboardingModal, OnboardingHelpButton } from '@/components/onboarding-modal';

export const unstable_settings = {
  anchor: '(tabs)',
};

export default function RootLayout() {
  return (
    <OnboardingProvider>
      <RootLayoutContent />
    </OnboardingProvider>
  );
}

function RootLayoutContent() {
  const colorScheme = useColorScheme();
  const { t } = useTranslation();

  return (
    <ThemeProvider value={colorScheme === 'dark' ? DarkTheme : DefaultTheme}>
      <Stack>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen
          name="processing"
          options={{
            title: t('processing.nav_title'),
            headerBackTitle: t('tabs.home'),
          }}
        />
        <Stack.Screen
          name="ball-seed"
          options={{
            title: t('ballSeed.nav_title'),
            headerBackTitle: t('tabs.record'),
          }}
        />
        <Stack.Screen
          name="results"
          options={{
            title: t('results.nav_title'),
            headerBackTitle: t('processing.nav_title'),
          }}
        />
        <Stack.Screen name="modal" options={{ presentation: 'modal', title: 'Modal' }} />
      </Stack>
      <OnboardingHelpButton />
      <OnboardingModal />
      <StatusBar style="auto" />
    </ThemeProvider>
  );
}
