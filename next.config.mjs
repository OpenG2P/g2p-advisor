/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  experimental: {
    serverActions: {
      bodySizeLimit: "2mb",
    },
    // The wiki client's hybrid search uses @xenova/transformers for local
    // embeddings, which pulls in onnxruntime-node — a native .node binary
    // webpack cannot bundle. Mark these as server externals so they're loaded
    // via a plain Node require at runtime instead of through the bundler.
    // (In Next 15 this moved to the top-level `serverExternalPackages`.)
    serverComponentsExternalPackages: ["@xenova/transformers", "onnxruntime-node", "sharp"],
  },
};

export default config;
