/* eslint-disable @next/next/no-img-element */

export function Logo({ size = 32 }: { size?: number }): JSX.Element {
  return (
    <img
      src="/logos/openg2p-horizontal-light.svg"
      alt="OpenG2P"
      style={{ height: size, width: "auto" }}
    />
  );
}
