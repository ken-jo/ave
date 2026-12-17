import type { ToolResultImage } from "./types.js";

/** Owned by one browser_execute. The queue holds work and metadata, never past images. */
export class BrowserCodeCaptures {
  private tail: Promise<void> = Promise.resolve();
  private refused = false;
  image: ToolResultImage | undefined;

  refuse(): void {
    this.refused = true;
    this.image = undefined;
  }

  run<T extends { image?: ToolResultImage; isError: boolean; hostRefused?: true }, R>(
    signal: AbortSignal,
    capture: () => Promise<T>,
    metadata: (result: T) => R,
  ): Promise<R> {
    const task = this.tail.then(async () => {
      signal.throwIfAborted();
      if (this.refused) throw new Error("Browser action refused by host");
      // Release the previous frame before starting the next capture. A failed
      // final attempt must not present an older image as the current page.
      this.image = undefined;
      const result = await capture();
      signal.throwIfAborted();
      if (result.hostRefused) this.refuse();
      else if (!this.refused && !result.isError) this.image = result.image;
      return metadata(result);
    });
    this.tail = task.then(() => {}, () => {});
    return task;
  }
}
