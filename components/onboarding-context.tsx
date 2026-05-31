import { createContext, useContext, useState, type ReactNode } from "react";

type OnboardingContextValue = {
  visible: boolean;
  open: () => void;
  close: () => void;
};

const OnboardingContext = createContext<OnboardingContextValue | null>(null);

export function OnboardingProvider({ children }: { children: ReactNode }) {
  // Starts visible so the guide shows on every app launch.
  const [visible, setVisible] = useState(true);

  return (
    <OnboardingContext.Provider
      value={{
        visible,
        open: () => setVisible(true),
        close: () => setVisible(false),
      }}
    >
      {children}
    </OnboardingContext.Provider>
  );
}

export function useOnboarding(): OnboardingContextValue {
  const ctx = useContext(OnboardingContext);
  if (!ctx) {
    throw new Error("useOnboarding must be used within an OnboardingProvider");
  }
  return ctx;
}
