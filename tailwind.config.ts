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
          orange: "#F07B1A",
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
