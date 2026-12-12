import { useEffect, useState } from "react";
import api from "../services/api";
import { logger } from "../services/logger";
import { detectCompanionDownloadPlatform } from "../utils/platform";

export function useCompanionStatusAvailability(): boolean {
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    let active = true;
    async function checkAvailability() {
      const platform = await detectCompanionDownloadPlatform();
      if (!active || !platform) return;
      const { assets } = await api.getCompanionDownloads();
      if (active) setAvailable(Boolean(assets[platform]));
    }
    void checkAvailability().catch((error: unknown) => {
      if (active) logger.warn("Could not determine Companion installer availability", { error }, "companion");
    });
    return () => {
      active = false;
    };
  }, []);

  return available;
}
