import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  serverExternalPackages: ["better-sqlite3", "ws"],
  allowedDevOrigins: [
    "*.run.app",
    "*.asia-east1.run.app",
    "ais-dev-ri5jj4onnsreeg7i3qjpdz-898467965178.asia-east1.run.app",
    "ais-pre-ri5jj4onnsreeg7i3qjpdz-898467965178.asia-east1.run.app",
    "localhost",
    "127.0.0.1",
  ],
};

export default nextConfig;
