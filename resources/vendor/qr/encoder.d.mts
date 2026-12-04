export function encode(text: string, options: { border: number }): {
  readonly size: number;
  readonly data: readonly (readonly boolean[])[];
};
