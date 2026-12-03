import type { NextConfig } from "next";
import { securityHeadersForNextConfig } from "./lib/security-headers";

const nextConfig: NextConfig = {
  async headers() {
    return securityHeadersForNextConfig();
  },
};

export default nextConfig;
