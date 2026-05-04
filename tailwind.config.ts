import type { Config } from "tailwindcss";
import typography from "@tailwindcss/typography";

/**
 * Colours from /Users/puneet/Documents/OpenG2P/repos/branding/guidelines.txt.
 * Yellow and black are the primary palette; orange medium-use; magenta sparingly;
 * blues used rarely. Greys for surfaces and borders.
 */
const config: Config = {
  content: ["./src/**/*.{ts,tsx,js,jsx,mdx}"],
  theme: {
    extend: {
      colors: {
        brand: {
          yellow: "#F5BB1A",
          black: "#061327",
          // bg-brand-orange       → DEFAULT (saturated, used for buttons / Chat-mode toggle)
          // bg-brand-orange-light → same hue (~28°), ~10% lighter (62% L vs 52% L)
          //                          used for chat-message bubbles for a softer look
          orange: {
            DEFAULT: "#F07B1A",
            light: "#F8A85E",
          },
          magenta: "#88498F",
          grey: "#C4C4C4",
          "grey-light": "#F6F6F6",
          blue: "#2A477A",
        },
      },
      fontFamily: {
        sans: ["Roboto", "ui-sans-serif", "system-ui", "sans-serif"],
        slab: ["'Roboto Slab'", "ui-serif", "Georgia", "serif"],
      },
    },
  },
  plugins: [typography],
};

export default config;
