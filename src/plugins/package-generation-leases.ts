/** The life of one package activation. Unlike an extension's lease it has no runtime state to pin. */
export interface PackageGenerationLease {
  readonly generation?: undefined;
  readonly switchedOff?: AbortSignal;
  release(): void;
}

/** Leases an activation this source published, or returns undefined when it did not publish it or has retired it. */
export type PackageGenerationLeaseSource = (pluginId: string, generationId: string) => PackageGenerationLease | undefined;

/**
 * Packages publish their own activations, one per kind of program, under an owner id of the form `<kind>/<name>`.
 * An extension id has no slash, so the kind alone says whether a package owns a generation.
 */
export class PackageGenerationLeases {
  private readonly sources = new Map<string, Set<PackageGenerationLeaseSource>>();

  registerPackageGenerationSource(ownerPrefix: string, source: PackageGenerationLeaseSource): void {
    if (!/^[a-z-]+\/$/u.test(ownerPrefix)) throw new Error(`package owner prefix '${ownerPrefix}' is invalid`);
    const sources = this.sources.get(ownerPrefix) ?? new Set();
    this.sources.set(ownerPrefix, sources.add(source));
  }

  owns(pluginId: string): boolean {
    return pluginId.includes("/");
  }

  async acquireExact(pluginId: string, generationId: string): Promise<PackageGenerationLease> {
    for (const source of this.sources.get(pluginId.slice(0, pluginId.indexOf("/") + 1)) ?? []) {
      const lease = source(pluginId, generationId);
      if (lease) return lease;
    }
    throw new Error(`package '${pluginId}' generation '${generationId}' is not active`);
  }
}
