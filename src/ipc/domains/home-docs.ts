import { CHANNELS } from "../../contract/app-contract.js";
import { listAveHomeDocUpgradeMarkers, type AveHomeDocUpgradeMarker } from "../../main/seed-ave-home-docs.js";
import { createCoreChannels } from "../core-command.js";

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
  createCoreChannels().handleCall(CHANNELS.homeDocs.upgradeMarkersList, [], () => {
    return {
      markers: listAveHomeDocUpgradeMarkers().map((marker) => ({
        ...marker,
        markerDisplayPath: displayPath(marker.markerPath),
        sourceDisplayPath: displayPath(marker.sourcePath),
      })),
    } satisfies HomeDocsStatus;
  });
}
