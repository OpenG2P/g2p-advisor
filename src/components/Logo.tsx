/* eslint-disable @next/next/no-img-element */

export interface LogoProps {
  /** Height in pixels. Width auto-scales. */
  size?: number;
  /** Choose the variant suited to the surrounding background. */
  variant?: "light" | "dark";
}

export function Logo({ size = 32, variant = "light" }: LogoProps): JSX.Element {
  const src =
    variant === "dark"
      ? "/logos/favicon-for-dark-background.svg"
      : "/logos/openg2p-horizontal-light.svg";
  return (
    <img
      src={src}
      alt="OpenG2P"
      style={{ height: size, width: "auto" }}
    />
  );
}
