import type { NextConfig } from "next";
import { LIBRARY_FILES } from "./lib/libraries.ts";

const nextConfig: NextConfig = {
  headers: async () =>
    // Only files that exist, so that no 404 is kept
    LIBRARY_FILES.map((source) => ({
      source,
      headers: [
        { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
        { key: "X-Content-Type-Options", value: "nosniff" },
      ],
    })),
};

export default nextConfig;
