import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

export interface UpdateCheckResult {
  available: boolean;
  version?: string;
  body?: string;
  update?: Update;
}

export async function checkForAppUpdate(): Promise<UpdateCheckResult> {
  const update = await check();
  if (!update) {
    return { available: false };
  }
  return {
    available: true,
    version: update.version,
    body: update.body,
    update,
  };
}

export async function installAppUpdate(
  update: Update,
  onProgress?: (downloaded: number, total?: number) => void
): Promise<void> {
  let downloaded = 0;
  let total: number | undefined;
  await update.downloadAndInstall((event) => {
    if (event.event === "Started") {
      total = event.data.contentLength;
      onProgress?.(0, total);
    } else if (event.event === "Progress") {
      downloaded += event.data.chunkLength;
      onProgress?.(downloaded, total);
    } else if (event.event === "Finished") {
      onProgress?.(downloaded, total ?? downloaded);
    }
  });
  await relaunch();
}
