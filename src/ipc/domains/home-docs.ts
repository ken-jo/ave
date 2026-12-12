import { ipcMain } from "electron";
import { CHANNELS } from "../../contract/app-contract.js";
import { listAveHomeDocUpgradeMarkers, type AveHomeDocUpgradeMarker } from "../../main/seed-ave-home-docs.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";

interface HomeDocUpgradeMarkerView extends AveHomeDocUpgradeMarker {
  markerDisplayPath: string;
  sourceDisplayPath: string;
}

export interface HomeDocsStatus {
  markers: HomeDocUpgradeMarkerView[];
}

function displayPath(relativePath: string): string {
  return `~/.ave/${relativePath.replaceAll("\\", "/")}`;
}

export function registerHomeDocsHandlers(): void {
  ipcMain.handle(CHANNELS.homeDocs.upgradeMarkersList, (event) => {
    if (!admitHostRendererSender(event, CHANNELS.homeDocs.upgradeMarkersList)) return UNAUTHORIZED_FRAME;
    return {
      markers: listAveHomeDocUpgradeMarkers().map((marker) => ({
        ...marker,
        markerDisplayPath: displayPath(marker.markerPath),
        sourceDisplayPath: displayPath(marker.sourcePath),
      })),
    } satisfies HomeDocsStatus;
  });
}
