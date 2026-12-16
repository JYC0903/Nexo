import sharp from "sharp";

const BACKGROUNDS = {
  production: ["#1F3059", "#080D1F"],
  development: ["#185473", "#08182E"],
  preview: ["#413479", "#100E29"],
} as const;

export type IconChannel = keyof typeof BACKGROUNDS;

export function renderNexoIcon(
  mark: string,
  channel: IconChannel,
  shape: "mac" | "square" | "rounded" | "foreground" | "background",
  size: number,
) {
  const [start, end] = BACKGROUNDS[channel];
  const box = shape === "mac" ? "0 0 1024 1024" : "82 82 860 860";
  const radius = shape === "mac" || shape === "rounded" ? 192 : 0;
  const background = `<defs>
    <linearGradient id="navy" x2="1" y2="1">
      <stop stop-color="${start}"/><stop offset="1" stop-color="${end}"/>
    </linearGradient>
  </defs>
  <rect x="82" y="82" width="860" height="860" rx="${radius}" fill="url(#navy)"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="${box}">
    ${shape === "foreground" ? "" : background}
    ${shape === "background" ? "" : mark}
  </svg>`;
  return sharp(Buffer.from(svg)).resize(size, size);
}
