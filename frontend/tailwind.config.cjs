module.exports = {
  content: ["./frontend/index.html", "./frontend/src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: "#070a13",
        panel: "#0d1220",
        cyan: "#58e4ed",
        violet: "#a78bfa",
      },
      fontFamily: {
        sans: ["Inter", "ui-sans-serif", "system-ui", "sans-serif"],
        display: ["Space Grotesk", "Inter", "sans-serif"],
      },
      boxShadow: {
        glow: "0 0 42px rgba(88, 228, 237, 0.12)",
      },
    },
  },
  plugins: [],
};
