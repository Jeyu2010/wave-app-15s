import { useMemo, useRef, useState } from "react";
import {
  LayoutChangeEvent,
  PanResponder,
  StyleSheet,
  Text,
  View,
} from "react-native";

const KNOB = 30;
const TRACK_HEIGHT = 46;

type BallSizeSliderProps = {
  /** Current ball diameter, image pixels. */
  value: number;
  /** Diameter at the far right of the track. */
  maximum: number;
  disabled?: boolean;
  accessibilityLabel: string;
  /** Called with the diameter the knob position names, in image pixels. */
  onChange: (diameterPx: number) => void;
};

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

/**
 * Absolute size slider: where the knob sits along the track *is* the ball
 * diameter, from 0 at the left to `maximum` at the right.
 *
 * Deliberately positional rather than a relative nudge — a drag that only
 * added to the current size gave no sense of where you were in the range and
 * accumulated error over repeated gestures.
 *
 * Touches are read from `locationX` on the track, so every child is
 * `pointerEvents="none"`; otherwise a touch landing on the knob or a label
 * would report coordinates relative to that child instead of the track.
 */
export function BallSizeSlider({
  value,
  maximum,
  disabled = false,
  accessibilityLabel,
  onChange,
}: BallSizeSliderProps) {
  const [trackWidth, setTrackWidth] = useState(0);
  const [dragging, setDragging] = useState(false);
  const widthRef = useRef(0);
  const disabledRef = useRef(disabled);
  const maximumRef = useRef(maximum);
  const onChangeRef = useRef(onChange);
  disabledRef.current = disabled;
  maximumRef.current = maximum;
  onChangeRef.current = onChange;

  const panResponder = useMemo(() => {
    const emit = (locationX: number) => {
      const width = widthRef.current;
      if (disabledRef.current || width <= 0) return;
      const fraction = clamp(locationX / width, 0, 1);
      onChangeRef.current(fraction * maximumRef.current);
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => !disabledRef.current,
      onMoveShouldSetPanResponder: () => !disabledRef.current,
      onPanResponderGrant: (event) => {
        if (disabledRef.current) return;
        setDragging(true);
        emit(event.nativeEvent.locationX);
      },
      onPanResponderMove: (event) => emit(event.nativeEvent.locationX),
      onPanResponderRelease: () => setDragging(false),
      onPanResponderTerminate: () => setDragging(false),
    });
  }, []);

  function handleLayout(event: LayoutChangeEvent) {
    const width = event.nativeEvent.layout.width;
    widthRef.current = width;
    setTrackWidth(width);
  }

  const fraction = maximum > 0 ? clamp(value / maximum, 0, 1) : 0;
  const travel = Math.max(0, trackWidth - KNOB);

  return (
    <View>
      <View
        accessibilityRole="adjustable"
        accessibilityLabel={accessibilityLabel}
        accessibilityValue={{ min: 0, max: maximum, now: Math.round(value) }}
        onLayout={handleLayout}
        style={[styles.track, disabled && styles.disabled]}
        {...panResponder.panHandlers}
      >
        <View pointerEvents="none" style={styles.rail} />
        <View
          pointerEvents="none"
          style={[styles.railFilled, { width: fraction * travel + KNOB / 2 }]}
        />
        <View
          pointerEvents="none"
          style={[
            styles.knob,
            dragging && styles.knobActive,
            { left: fraction * travel },
          ]}
        >
          <View style={styles.grip} />
          <View style={styles.grip} />
        </View>
      </View>
      <View pointerEvents="none" style={styles.scale}>
        <Text style={styles.scaleTxt}>0</Text>
        <Text style={styles.scaleTxt}>{maximum}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    alignSelf: "stretch",
    height: TRACK_HEIGHT,
    justifyContent: "center",
  },
  disabled: { opacity: 0.45 },
  rail: {
    position: "absolute",
    left: 0,
    right: 0,
    height: 6,
    borderRadius: 3,
    backgroundColor: "#16273a",
    borderWidth: 1,
    borderColor: "#1e2d42",
  },
  railFilled: {
    position: "absolute",
    left: 0,
    height: 6,
    borderRadius: 3,
    backgroundColor: "#2e5f83",
  },
  knob: {
    position: "absolute",
    width: KNOB,
    height: KNOB,
    borderRadius: KNOB / 2,
    backgroundColor: "#4fc3f7",
    borderWidth: 2,
    borderColor: "#0a0e17",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
  },
  knobActive: { backgroundColor: "#8ed8ff" },
  grip: {
    width: 2,
    height: 11,
    borderRadius: 1,
    backgroundColor: "#0a0e17",
  },
  scale: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 2,
  },
  scaleTxt: {
    color: "#5a7a9a",
    fontSize: 10,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
});
