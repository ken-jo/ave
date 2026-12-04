export declare const MXC_RELEASE_GATE_PRODUCER_WORKFLOW: string;
export declare function checkMxcReleaseGateProducer(
  run: unknown,
  expected: { runId: string; repository: string; headSha: string; workflow?: string },
): { readonly runId: number; readonly headSha: string };
export declare function parseArguments(argv: readonly string[]): { file: string; runId: string; repository: string; headSha: string };
