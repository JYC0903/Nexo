import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function NexoMark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="Nexo"
      height={props.height}
      width={props.height}
      viewBox="192 192 640 640"
    >
      <ThemedPath
        d="M307 732V292L717 732V456"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="none"
        stroke="currentColor"
        strokeWidth={107}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <ThemedPath
        d="M650 292a67 67 0 1 0 134 0a67 67 0 1 0-134 0"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
