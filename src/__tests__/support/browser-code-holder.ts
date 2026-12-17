import { provenMacHolderRoute } from "./mac-holder-route.js";
import { provenLinuxHolderRouteFixture } from "./linux-holder-route.js";
import { provenLinuxHolderRoute, setProvenLinuxHolderRoute } from "../../permissions/linux-holder-route.js";

/** Use the real offline launcher on POSIX. Windows admission is exercised
 * separately with its boot-bound MXC route and the Windows desktop suite. */
export async function browserCodeHolderFixture(): Promise<{ release(): Promise<void> } | undefined> {
  if (process.platform === "darwin") return provenMacHolderRoute({ extensions: false });
  if (process.platform !== "linux") return undefined;
  const fixture = await provenLinuxHolderRouteFixture({ extensions: false });
  const route = provenLinuxHolderRoute();
  if (!route) {
    await fixture.release();
    throw new Error("Missing Linux holder fixture");
  }
  setProvenLinuxHolderRoute({ ...route, offlineProven: true });
  return fixture;
}
