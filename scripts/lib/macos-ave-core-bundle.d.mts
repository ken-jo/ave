interface MacosBundleContext {
  electronPlatformName: string;
  arch: number;
  targets: { name: string }[];
  appOutDir: string;
  packager: {
    appInfo: { productFilename: string };
    info: { options: { publish?: string } };
    platformSpecificBuildOptions: { notarize?: boolean; identity?: string | null; type?: string; hardenedRuntime?: boolean };
    addBuildFinalizeTask(task: () => Promise<void>): void;
  };
}
export declare function prepareMacosAveCoreBundle(context: MacosBundleContext): void;
export declare function stageMacosAveCoreBundle(context: MacosBundleContext): boolean;
export declare function verifyMacosAveCoreBundle(context: MacosBundleContext): { signing: "developer-id"; team: string } | undefined;
