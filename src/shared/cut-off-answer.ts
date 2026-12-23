/** A one-shot answer that ended at its output limit. `text` is what had arrived; it stops in the middle. */
export class CutOffAnswerError extends Error {
  constructor(readonly text: string) {
    super("The model's answer was cut off at its output limit");
    this.name = "CutOffAnswerError";
  }
}
