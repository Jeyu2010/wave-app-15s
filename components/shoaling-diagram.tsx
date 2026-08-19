import { StyleSheet, View } from "react-native";
import Svg, {
  Circle,
  Defs,
  G,
  Line,
  LinearGradient,
  Path,
  Rect,
  Stop,
  Text as SvgText,
} from "react-native-svg";

const WIDTH = 320;
const HEIGHT = 176;
const SURFACE_Y = 62;
const LEFT = 10;
const RIGHT = 310;

/** Seabed height at x: deep offshore on the left, rising toward shore. */
function seabedY(x: number): number {
  const progress = (x - LEFT) / (RIGHT - LEFT);
  // Ease so the slope steepens near shore, as a real profile does.
  return 158 - 84 * Math.pow(progress, 1.7);
}

/**
 * Wave surface. Moving into shallower water the wave shortens and grows —
 * this is the shoaling the app measures, so the drawing is generated from the
 * same relationship rather than being decorative.
 */
function surfacePath(): string {
  let phase = 0;
  const points: string[] = [];
  for (let x = LEFT; x <= RIGHT; x += 2) {
    const progress = (x - LEFT) / (RIGHT - LEFT);
    const wavelength = 74 - 40 * progress;
    const amplitude = 3.2 + 8.5 * Math.pow(progress, 2.1);
    phase += (2 * Math.PI * 2) / wavelength;
    const y = SURFACE_Y - Math.sin(phase) * amplitude;
    points.push(`${x === LEFT ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`);
  }
  return points.join(" ");
}

function surfaceYAt(x: number): number {
  let phase = 0;
  let y = SURFACE_Y;
  for (let cursor = LEFT; cursor <= x; cursor += 2) {
    const progress = (cursor - LEFT) / (RIGHT - LEFT);
    const wavelength = 74 - 40 * progress;
    const amplitude = 3.2 + 8.5 * Math.pow(progress, 2.1);
    phase += (2 * Math.PI * 2) / wavelength;
    y = SURFACE_Y - Math.sin(phase) * amplitude;
  }
  return y;
}

const SECTION_X = [96, 178, 258];

/**
 * Cross-section of what the app is actually doing: one ball drifting shoreward,
 * sampled at several points, with the seabed rising underneath it.
 */
export function ShoalingDiagram({ labels }: { labels: string[] }) {
  const seabed: string[] = [];
  for (let x = LEFT; x <= RIGHT; x += 4) {
    seabed.push(`${x === LEFT ? "M" : "L"}${x} ${seabedY(x).toFixed(1)}`);
  }
  const seabedLine = seabed.join(" ");

  return (
    <View style={styles.wrap}>
      <Svg width="100%" height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`}>
        <Defs>
          <LinearGradient id="water" x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor="#4fc3f7" stopOpacity="0.20" />
            <Stop offset="1" stopColor="#4fc3f7" stopOpacity="0.02" />
          </LinearGradient>
          <LinearGradient id="bed" x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor="#2e5f83" stopOpacity="0.55" />
            <Stop offset="1" stopColor="#2e5f83" stopOpacity="0.12" />
          </LinearGradient>
        </Defs>

        {/* Faint measurement grid */}
        <G opacity="0.16">
          {[0, 1, 2, 3, 4].map((row) => (
            <Line
              key={row}
              x1={LEFT}
              y1={22 + row * 32}
              x2={RIGHT}
              y2={22 + row * 32}
              stroke="#4fc3f7"
              strokeWidth="0.5"
              strokeDasharray="2 6"
            />
          ))}
        </G>

        {/* Water body and seabed */}
        <Path
          d={`${surfacePath()} L${RIGHT} 168 L${LEFT} 168 Z`}
          fill="url(#water)"
        />
        <Path d={`${seabedLine} L${RIGHT} 172 L${LEFT} 172 Z`} fill="url(#bed)" />
        <Path d={seabedLine} stroke="#4a86ad" strokeWidth="1.5" fill="none" />
        <Path
          d={surfacePath()}
          stroke="#8ed8ff"
          strokeWidth="1.8"
          fill="none"
        />

        {/* Depth sounding at each measured section */}
        {SECTION_X.map((x, index) => {
          const top = surfaceYAt(x);
          const bed = seabedY(x);
          return (
            <G key={x}>
              <Line
                x1={x}
                y1={top + 6}
                x2={x}
                y2={bed}
                stroke="#4fc3f7"
                strokeWidth="1"
                strokeDasharray="3 4"
                opacity="0.75"
              />
              <Circle cx={x} cy={bed} r="2" fill="#4fc3f7" />
              <Circle cx={x} cy={top} r="5.5" fill="#0a0e17" />
              <Circle
                cx={x}
                cy={top}
                r="4.5"
                fill="#ef9f27"
                stroke="#ffd08a"
                strokeWidth="1"
              />
              <SvgText
                x={x}
                y={bed + 13}
                fill="#6f8faa"
                fontSize="8"
                fontWeight="700"
                textAnchor="middle"
              >
                {labels[index] ?? ""}
              </SvgText>
            </G>
          );
        })}

        {/* Phone on the shore, filming out to sea */}
        <G>
          <Rect
            x={288}
            y={26}
            width={13}
            height={22}
            rx="3"
            fill="#0f1926"
            stroke="#4fc3f7"
            strokeWidth="1.2"
          />
          <Circle cx={294.5} cy={33} r="2" fill="#4fc3f7" />
          <Line
            x1={288}
            y1={40}
            x2={250}
            y2={54}
            stroke="#4fc3f7"
            strokeWidth="0.8"
            strokeDasharray="2 3"
            opacity="0.6"
          />
        </G>

        {/* Travel direction */}
        <G opacity="0.8">
          <Line
            x1={26}
            y1={18}
            x2={72}
            y2={18}
            stroke="#4fc3f7"
            strokeWidth="1.2"
          />
          <Path d="M72 14 L79 18 L72 22 Z" fill="#4fc3f7" />
        </G>
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    backgroundColor: "#0c1622",
    borderWidth: 1,
    borderColor: "#1e2d42",
    borderRadius: 14,
    overflow: "hidden",
    paddingVertical: 6,
    marginBottom: 22,
  },
});
