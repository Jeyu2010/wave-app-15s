import { useMemo, useRef, useState } from "react";
import { PanResponder, StyleSheet, Text, View } from "react-native";

type BallSizeDragProps = {
  disabled?: boolean;
  accessibilityLabel: string;
  /** Called once when the drag begins; capture the current circle here. */
  onStart: () => void;
  /**
   * Called with the cumulative display-pixel change since the drag began.
   * Positive grows the circle, so callers pass it straight to
   * `resizeBallCircle` against the selection captured in `onStart`.
   */
  onDrag: (displayRadiusDelta: number) => void;
};

/**
 * Vertical drag control for the ball circle: pull up to grow, push down to
 * shrink. Sits beside the −/+ buttons, which stay for fine single-pixel steps.
 *
 * Deltas are cumulative from the gesture start rather than incremental, which
 * matches the corner handle on the circle itself and keeps the arithmetic in
 * `resizeBallCircle` — dragging back to where you started restores the
 * original size exactly.
 */
export function BallSizeDrag({
  disabled = false,
  accessibilityLabel,
  onStart,
  onDrag,
}: BallSizeDragProps) {
  const [dragging, setDragging] = useState(false);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => !disabledRef.current,
        onMoveShouldSetPanResponder: () => !disabledRef.current,
        onPanResponderGrant: () => {
          if (disabledRef.current) return;
          setDragging(true);
          onStart();
        },
        onPanResponderMove: (_event, gesture) => {
          if (disabledRef.current) return;
          // Screen y grows downward, so dragging up must grow the circle.
          onDrag(-gesture.dy);
        },
        onPanResponderRelease: () => setDragging(false),
        onPanResponderTerminate: () => setDragging(false),
      }),
    [onDrag, onStart]
  );

  return (
    <View
      accessibilityRole="adjustable"
      accessibilityLabel={accessibilityLabel}
      style={[styles.track, disabled && styles.disabled]}
      {...panResponder.panHandlers}
    >
      <Text style={styles.hint}>+</Text>
      <View style={[styles.knob, dragging && styles.knobActive]}>
        <View style={styles.grip} />
        <View style={styles.grip} />
        <View style={styles.grip} />
      </View>
      <Text style={styles.hint}>−</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    width: 52,
    height: 132,
    borderRadius: 26,
    borderWidth: 1,
    borderColor: "#4fc3f7",
    backgroundColor: "#111e2e",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 8,
  },
  disabled: { opacity: 0.45 },
  hint: {
    color: "#8ed8ff",
    fontSize: 17,
    fontWeight: "700",
    lineHeight: 19,
  },
  knob: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: "#4fc3f7",
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
  },
  knobActive: { backgroundColor: "#8ed8ff" },
  grip: {
    width: 16,
    height: 2,
    borderRadius: 1,
    backgroundColor: "#0a0e17",
  },
});
