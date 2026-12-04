let readEnabled = (): boolean => false;

export function configureSeatbeltLocalPorts(readSetting: () => boolean): void {
  readEnabled = readSetting;
}

export function seatbeltLocalPortsEnabled(): boolean {
  return readEnabled();
}
