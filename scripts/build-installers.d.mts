export declare function parseArgs(argv: readonly string[]): {
  selected: string[];
  arch: string;
  publish: string;
  skipBuild: boolean;
  skipCodeSign: boolean;
  skipNativeRebuild: boolean;
  fast: boolean;
  dirOnly: boolean;
};
