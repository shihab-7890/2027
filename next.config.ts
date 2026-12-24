import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  serverExternalPackages: ["better-sqlite3", "ws"],
  allowedDevOrigins: [
    "*.run.app",
    "ais-dev-ftvzaikobk2v2kxamyrz64-898467965178.asia-east1.run.app",
    "ais-pre-ftvzaikobk2v2kxamyrz64-898467965178.asia-east1.run.app",
    "localhost",
    "127.0.0.1",
  ],
};

export default nextConfig;
