const STAGING_BLOCK_BYTES = 1024 * 1024;

/**
 * A staging write rechecks home authority, which can cost more than decoding
 * a small network or inflater chunk. Batch those chunks before the space and
 * authority checks. Stop on the first overrun, even inside a partial block.
 */
export async function* stagingBlocks(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  size: number,
  mismatch: (actual: number) => Error,
): AsyncGenerator<Uint8Array> {
  let actual = 0;
  let block: Buffer | undefined;
  let used = 0;
  for await (const chunk of chunks) {
    if (chunk.byteLength === 0) continue;
    actual += chunk.byteLength;
    if (actual > size) throw mismatch(actual);
    if (used === 0 && (chunk.byteLength >= STAGING_BLOCK_BYTES || actual === size)) {
      yield chunk;
      continue;
    }
    // The source may reuse its storage on the next read.
    block ??= Buffer.allocUnsafe(Math.min(size, STAGING_BLOCK_BYTES));
    let offset = 0;
    while (offset < chunk.byteLength) {
      const length = Math.min(block.length - used, chunk.byteLength - offset);
      block.set(chunk.subarray(offset, offset + length), used);
      used += length;
      offset += length;
      if (used === block.length) {
        yield block;
        used = 0;
      }
    }
  }
  if (actual !== size) throw mismatch(actual);
  if (used && block) yield block.subarray(0, used);
}
