/** Formats a Windows file identity the way the supervisor reports FILE_ID_INFO: little-endian volume serial, then the FileId bytes as stored. */
export function mxcHeldImageIdentity(volumeSerial: string, fileId: string): string {
  const volume = Buffer.alloc(8);
  volume.writeBigUInt64LE(BigInt(volumeSerial));
  const id = Buffer.from(fileId.replace(/^0x/iu, "").padStart(32, "0"), "hex").reverse();
  return volume.toString("hex") + id.toString("hex");
}
