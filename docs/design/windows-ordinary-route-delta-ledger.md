# Windows ordinary-route delta ledger

Baseline `b06e62407`. Launch implementation under review `6d240a3bb`. This inventory records every zero-context hunk that removes or replaces a line in an existing production file under `src/`. It includes adjacent approval and turn integration so that the review can narrow scope without losing hunks. Test fixtures, docs, new files and additive-only hunks are outside the inventory.

`Before` and `After` show starting line and count. `Neutral by parity` identifies the matching scenario in `src/permissions/__tests__/windows-ordinary-parity.test.ts`. Its scope is the ordinary behavior observed by that scenario. `Host-only` identifies a host-only effect or an ordinary path that continues through its original arm. `Open` means the inventory is complete but the disposition needs a focused parity trace, a source review proving host-only impact, or a reversion. Open hunks leave P7 incomplete.


The inventory contains **202** hunks. 28 have scoped parity evidence, 39 are host-only, and 135 remain open.

Reproduce the inventory with `git diff --no-renames --unified=0 b06e62407 6d240a3bb -- src`. Skip test paths and ranges with a zero-length old side. The acceptance pass changes no production source, so the hunk coordinates also apply to its final commit.

## `src/boot/steps/sandbox-init.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 9 | 9 | Open | import { configureWindowsNoRecordPolicy, getMxcReleaseGateState, getWindowsNoRecordPolicy, registerM |
| 56 | 56,4 | Open | else log.warn(fields, "boot: release-gate record refused (%s); extension containers stay unavailable |

## `src/engine/turn/run-turn.ts`

Approval or turn integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 250 | 251,4 | Host-only | Desktop owner context or host authorization at ingress |
| 255 | 259 | Host-only | Desktop owner context or host authorization at ingress |
| 262 | 266 | Host-only | Desktop owner context or host authorization at ingress |
| 717 | 721 | Host-only | Desktop owner context or host authorization at ingress |

## `src/hooks/script-hook-manager.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 193 | 200 | Open | replacements.set(pluginProjectionKey(projection), Object.freeze(entries)); |
| 357 | 364 | Open | runHookChain(activeEntries.map(toRunnable), stdinPayload, this.executionOptions(options))); |
| 400 | 407 | Open | runHookChain(activeEntries.map(toRunnable), stdinPayload, this.executionOptions(options))); |
| 450 | 457 | Open | runHookChain(activeEntries.map(toRunnable), stdinPayload, this.executionOptions(options))); |
| 511,2 | 518 | Open | function pluginProjectionKey(projection: PreparedPluginHookProjection): string { |

## `src/hooks/script-hook-runner.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 300,3 | 305,2 | Open | Fixture does not compare the composed environment |
| 357 | 372 | Open | Fixture does not exercise the unsupported shell flavor |
| 363,20 | 377,0 | Open | const extensionPluginId = confinement?.pluginId ?? (process.platform === "win32" ? runnable.pluginOw |
| 390 | 385 | Host-only | Adds an unconfined holder to a type |
| 417,25 | 412,89 | Open | if (containedRoute) { |
| 463 | 525 | Open | } else if (sandboxEnabled && hookResources) { |
| 504 | 566 | Open | if (windowsSpawn) await forceKillManagedChildProcess(windowsSpawn.child, "hook caller aborted"); |
| 509 | 571 | Open | if (windowsSpawn) forceKillManagedChildProcess(windowsSpawn.child, "hook shell policy changed"); |
| 517 | 579 | Open | if (windowsSpawn) forceKillManagedChildProcess(windowsSpawn.child, "hook command permission changed" |
| 532 | 594 | Open | const child = spawnManaged( |
| 562 | 625 | Open | if (child !== undefined) void forceKillManagedChildProcess(child, "hook caller aborted"); |
| 639,2 | 702,4 | Open | forceKillManagedChildProcess(child, "hook timeout"); |
| 676 | 741 | Open | forceKillManagedChildProcess(child, "hook stdin write failed"); |
| 688 | 753,4 | Open | } finally { disposeCommandWorkingDirectory?.(); } |
| 691,2 | 759,4 | Open | function stopPreparedHolder(holder: MxcBundledHolder, hookId: string): void { |
| 861 | 931 | Host-only | Adds an unconfined holder to a type |
| 883 | 953,2 | Open | const stop = (): void => { void holder.release().catch(() => {}); }; |
| 923 | 994 | Open | await holder.release(); |

## `src/lib/permission-log.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 1 | 1 | Host-only | Desktop owner context or host authorization at ingress |

## `src/marketplace/app/mcp-installer.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 328 | 341 | Open | export async function assertInstalledMcpFilesIntact( |
| 330 | 343 | Open | ): Promise<string \| undefined> { |
| 342,2 | 355,8 | Open | await assertSelectedTree(serverId, installDir, record.origin?.filesTree); |
| 387 | 411,4 | Open | for (const name of await readdir(installDir)) { |

## `src/marketplace/content/agent-plugin-mcp-runtime.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 287,3 | 287,7 | Open | { pluginId, generationId: activationId }, deferConnections ? [] : projections, trust, item.localExec |
| 388 | 392,2 | Open | private async retryLocalStart(name: string, projection: PreparedPluginMcpProjection, signal?: AbortS |
| 392 | 397 | Open | await this.reconnectLocal(name, projection.owner.localId, projection.serverId, signal); |
| 396 | 401,2 | Open | async reconnectLocal(name: string, server: string, expectedServerId?: string, signal?: AbortSignal): |
| 404 | 410,2 | Open | (next, turnSignal) => this.retryLocalStart(name, next, turnSignal), signal); |

## `src/mcp/mcp-client.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 490 | 509,5 | Open | ? new StdioTransport(this.config as McpStdioServerConfig, admitSpawn, startup?.signal) |
| 1192 | 1215,3 | Neutral by parity | MXC lost release quarantines only its runtime ID |
| 1776 | 1800,0 | Open | const terminatingContainedMcpServers = new Map<string, Promise<void>>(); |
| 1780 | 1804 | Host-only | Adds an unconfined holder to a type |
| 1806 | 1835,0 | Open | class StdioTransport implements McpTransport { |
| 1851,8 | 1887,49 | Open | // A selected container backend runs the server as its own extension holder through the native entry |
| 1864,2 | 1947,2 | Open | assertExtensionStartAllowed({ start: { key: startKey, identity: mcpStdioStartIdentity(this.config),  |
| 1886 | 1978 | Neutral by parity | User stdio reconnect and bundled stdio replacement |
| 1892 | 1984 | Neutral by parity | User stdio reconnect and bundled stdio replacement |
| 2016 | 2116 | Open | private async openContained( |
| 2020 | 2120,2 | Open | ): Promise<void> { |
| 2027 | 2128,2 | Neutral by parity | MXC lost release quarantines only its runtime ID |
| 2034 | 2136 | Open | const holder = await spawnMxcBundledHolder({ |
| 2046 | 2148,8 | Open | ...(this.admitStart ? { assertStillValid: this.admitStart } : {}), |
| 2070 | 2187 | Host-only | Adds an unconfined holder to a type |
| 2086 | 2203 | Neutral by parity | MXC lost release quarantines only its runtime ID |
| 2097 | 2214,7 | Neutral by parity | MXC lost release quarantines only its runtime ID |
| 2099,3 | 2222,3 | Neutral by parity | MXC lost release quarantines only its runtime ID |
| 2108 | 2234,0 | Open | class StdioTransport implements McpTransport { |
| 2160,3 | 2286,4 | Neutral by parity | Ordinary MCP waits for the MXC holder after startup cancellation |
| 2185 | 2312 | Neutral by parity | User stdio reconnect and bundled stdio replacement |
| 2200 | 2326,0 | Open | class StdioTransport implements McpTransport { |

## `src/mcp/mcp-manager.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 8 | 9 | Open | import { assertInstalledMcpFilesIntact, prepareLegacyMcpPackages, retireLegacyMcpRecords } from "../ |
| 199,2 | 200,2 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 208 | 209 | Open | private readonly localStarts = new Map<string, { owner: PluginMcpOwner; drop: () => void }>(); |
| 280 | 284 | Open | private readonly bundledSecrets?: BundledSecretStore, |
| 762 | 767 | Open | const existing = this.clients.get(config.id); |
| 776,2 | 781,2 | Open | const marketplacePayloadRoot = config.transport === "stdio" \|\| windowsSelection |
| 900 | 920,3 | Host-only | Adds host routing to a handler, preserving the ordinary arm verbatim |
| 1352 | 1378 | Open | await this.bundledReconnect.run({ stableId, finalizations, oauthCandidate }, () => source.reconnect( |
| 1362 | 1388 | Open | retryLocalStart: (projection: PreparedPluginMcpProjection, signal?: AbortSignal) => Promise<boolean> |
| 1381 | 1408 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1395 | 1423 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1398,2 | 1426,4 | Open | if (!signal \|\| signal.aborted) return; |
| 1401,2 | 1431,2 | Open | this.localStarts.delete(serverId); |
| 1405,2 | 1435,2 | Open | signal.addEventListener("abort", drop, { once: true }); |
| 1415 | 1445,7 | Open | options?: { signal?: AbortSignal; retryLocalStart?: (projection: PreparedPluginMcpProjection, signal |
| 1419 | 1455 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1422,6 | 1458,4 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1431 | 1465 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1442 | 1476 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1500 | 1534,2 | Open | if (!this.bundledSecrets) throw new Error("bundled MCP credential store is unavailable"); |
| 1504 | 1539,2 | Open | const stored = await this.bundledSecrets.getSecret(bundledCredentialKey(packageRef, bundled.server)) |
| 1537 | 1573,3 | Open | const admitStart = local ? () => { |
| 1540,2 | 1578,3 | Open | if (options?.localServerId) local.assertReconnect(); |
| 1586 | 1688 | Open | if (!await retry(projection, turnSignal) && !turnSignal?.aborted) this.deferLocalStart(projection, s |
| 1589 | 1691 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1628,2 | 1734,2 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1700,2 | 1806,7 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1703,2 | 1814,2 | Open | const localId = prepared.records[0]?.projection.owner.localId ?? prepared.localStarts[0]?.projection |
| 1816 | 1927 | Open | for (const { owner, drop } of this.localStarts.values()) { |
| 1829 | 1940 | Open | this.localStarts.get(serverId)?.drop(); |
| 1898 | 2009 | Open | for (const { drop } of this.localStarts.values()) drop(); |

## `src/mcp/portable-launcher.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 11 | 20 | Open | if (!args[0] \|\| !(args[0].startsWith("./") \|\| args[0].startsWith("${PLUGIN_ROOT}/"))) refuse(); |

## `src/permissions/approval-gate.ts`

Approval or turn integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 662 | 663,2 | Open | if ((decision.choice === "allow-once") !== Object.values(choices).includes("yes")) return "extension |
| 2082,3 | 2087,2 | Host-only | Trusted start schema, ask or approval rendering |
| 2131 | 2135 | Host-only | Trusted start schema, ask or approval rendering |
| 2138 | 2142 | Host-only | Trusted start schema, ask or approval rendering |
| 2553 | 2559 | Host-only | Trusted start schema, ask or approval rendering |

## `src/permissions/asrt-sandbox.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 1010,2 | 1022,9 | Open | const writeFloor = literalDenies([...sensitiveWriteDenies, ...admitted.denyWrite, |
| 1041 | 1060 | Open | return { model, assertStillValid }; |
| 2090 | 2115 | Host-only | Desktop owner context or host authorization at ingress |

## `src/permissions/confined-child.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 47,4 | 49,5 | Open | import { isWindowsPathAtOrUnder, rankMxcFilesystem, strictlyUnder, type MxcFilesystemGrants } from " |
| 59 | 64 | Open | import { onWindowsContainerEvidenceChanged } from "./windows-confinement-evidence.js"; |
| 67 | 72 | Open | import { onMxcHolderLifetimeAdmissionSealed, registerMxcHolderLifetime } from "./mxc-holder-lifetime |
| 149 | 154 | Open | readonly assertStillValid?: () => void; |
| 364,2 | 381,5 | Open | assertExtensionStartAllowed(process.platform === "darwin" && userHookOwner ? { backend: "mxc", userH |
| 484 | 504,2 | Open | const { admitted, grants, ownRoots, footprintPaths } = await runWithSandboxWritePreflight(spec.signa |
| 520 | 543,4 | Open | grants = rankMxcFilesystem(windows.model); |
| 529 | 555 | Open | if (spec.egressOwner.role !== "plugin-child") { |
| 546 | 573,3 | Open | assertMxcNoWritableDenyAncestorExposure(grants, lookup); |
| 560,2 | 589,4 | Open | return { admitted, grants, ownRoots, footprintPaths }; |
| 570,2 | 601,55 | Open | if (!spec.holder \|\| typeof spec.holder !== "object" \|\| admittedNativeHolderIdentities.has(spec.h |
| 632 | 716 | Open | const assertHolder = () => { |
| 634 | 718 | Open | spec.assertStillValid?.(); |
| 729,10 | 813 | Open | const windowsPlan = isMacExtensionPlan(plan) ? undefined : plan; |
| 740,2 | 815,2 | Open | const assertPreparation = () => { |
| 759 | 843 | Open | paths: [...footprintPaths.keys(), ...[...footprintPaths.values()].filter((target): target is string  |
| 767 | 851 | Open | assertPreparation(); |
| 770 | 854,12 | Open | consumeMxcExtensionAdmission(admission, currentIdentity()); |
| 863,2 | 958,2 | Open | const assertStillValid = (): void => { |
| 882 | 977 | Open | assertStillValid(); |
| 902 | 997,2 | Open | child = spawn(program, args, options); |

## `src/permissions/extension-start-asker.ts`

Approval or turn integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 19 | 19,4 | Host-only | Trusted start schema, ask or approval rendering |
| 51 | 54,2 | Host-only | Trusted start schema, ask or approval rendering |
| 54 | 58 | Host-only | Trusted start schema, ask or approval rendering |

## `src/permissions/extension-start-consent.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 2 | 2,2 | Host-only | Trusted start schema, ask or approval rendering |
| 42 | 46,4 | Open | const liveConsents = new WeakMap<ExtensionStartConsent, ExtensionStartIdentity & { signal?: AbortSig |
| 44 | 51 | Open | function mintAuthority(start: ExtensionStartIdentity, signal?: AbortSignal): ExtensionStartAuthority |
| 47 | 54 | Open | liveConsents.set(consent, { ...bound, signal }); |
| 69 | 76,2 | Open | const live = typeof start.identity === "string" && start.identity.length > 0 && bound !== undefined  |
| 140 | 150 | Host-only | Trusted start schema, ask or approval rendering |
| 346 | 441 | Open | settleAsked(asked, answer); |
| 409 | 518,2 | Neutral by parity | User and bundled stdio deferred reconnect to MXC |
| 411 | 521,5 | Open | if (asking.has(waiting.key)) continue; |

## `src/permissions/launcher-environment.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 29 | 29 | Host-only | Desktop owner context or host authorization at ingress |

## `src/permissions/mxc-extension-process.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 4 | 4 | Open | import { mkdirSync } from "node:fs"; |
| 16,5 | 16,6 | Open | import { isMxcSupervisorLoaderOverride } from "./mxc-supervisor-transport.js"; |
| 353,2 | 355 | Open | export function mxcSupervisorEnvironment(base: Readonly<Record<string, string>> = buildSafeChildEnv( |
| 365 | 365,0 | Open | mkdirSync(stateDirectory, { recursive: true }); |
| 374,5 | 436 | Open | if (process.platform !== "win32") throw new MxcCapabilityUnavailableError("Native extension processe |
| 401,6 | 459,2 | Open | const paths = [request.workingDirectory, ...(filesystem?.readwritePaths ?? []), ...(filesystem?.read |
| 410 | 464 | Open | env, cwd: resources.resourcePath, stdio: ["pipe", "pipe", "pipe", "pipe"], |

## `src/permissions/mxc-holder-lifetime.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 37,2 | 42 | Open | /** Register before native creation; the closure also owns resources allocated by a failed start. */ |
| 40 | 44,8 | Open | const holder: MxcHolderLifetime = { label, cleanup }; |
| 42 | 53 | Open | return { release: () => releaseHolder(holder) }; |

## `src/permissions/mxc-ranked-holder-filesystem.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 3,2 | 4,18 | Neutral by parity | Ordinary MXC deny ranking and provenance |
| 22 | 45,0 | Neutral by parity | Ordinary MXC deny ranking and provenance |
| 33 | 56,45 | Neutral by parity | Ordinary MXC deny ranking and provenance |

## `src/permissions/mxc-supervisor-bootstrap.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 189,7 | 190 | Open | if (process.platform !== "win32" \|\| !["x64", "arm64"].includes(process.arch)) { |

## `src/permissions/mxc-supervisor-transport.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 3 | 3,11 | Open | import { MxcProcessContractError } from "./mxc-extension-errors.js"; |

## `src/permissions/mxc-windows.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 577 | 579,4 | Host-only | Typed backend evidence consumed by host eligibility |
| 1255 | 1263 | Neutral by parity | Ordinary MXC deny ranking and provenance |
| 1403,2 | 1412,2 | Neutral by parity | Ordinary MXC deny ranking and provenance |
| 1410 | 1419,5 | Open | return withLocalityDecision(() => admitObligations({ purpose: "mxc-launch", principal: "mxc", rows:  |
| 1537 | 1551,5 | Neutral by parity | Ordinary MXC deny ranking and provenance |

## `src/permissions/windows-confinement-evidence.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 9 | 9 | Host-only | Typed backend evidence consumed by host eligibility |
| 25 | 26 | Host-only | Typed backend evidence consumed by host eligibility |
| 74 | 76,3 | Host-only | Typed backend evidence consumed by host eligibility |
| 83 | 87 | Host-only | Typed backend evidence consumed by host eligibility |
| 162,2 | 166,4 | Host-only | Typed backend evidence consumed by host eligibility |
| 168,2 | 174,3 | Host-only | Typed backend evidence consumed by host eligibility |

## `src/permissions/windows-watched-rows.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 261,29 | 297 | Open | const anchors = rows.map((row) => { |

## `src/plugins/isolation/child-loopback-link.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 479 | 485,10 | Open | socket.write(requestLine); |
| 482,5 | 497 | Open | (error: unknown) => { |

## `src/plugins/isolation/mxc-plugin-child.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 34 | 36 | Open | assertCurrent(): void; |
| 44 | 46 | Host-only | Adds an unconfined holder to a type |
| 53 | 55 | Host-only | Adds an unconfined holder to a type |
| 206,2 | 209 | Open | let admitted: MxcConfinedChildSpawn; |
| 210 | 212,5 | Open | const staging = assertMxcHolderStaging({ stagingParent: mxcStagingParent(process.platform), home: la |
| 233,2 | 239,2 | Open | assertStillValid: () => { |
| 240 | 246,6 | Open | ...(process.platform === "win32" ? { assertRequest: (request: ContainerRequest, cwd: string) => asse |

## `src/plugins/isolation/out-of-process-plugin.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 94 | 99,3 | Open | import { spawnMxcPluginChild, type MxcPluginChild, type MxcPluginChildLaunch } from "./mxc-plugin-ch |
| 870,5 | 897,8 | Neutral by parity | Entry/process plugin child ordinary traces |
| 934 | 964 | Neutral by parity | Entry/process plugin child ordinary traces |
| 944,16 | 974 | Open | const launch = await spec.prepareMxcChild({ ...intent, pluginDataDir: context.pluginDataDir, envelop |
| 971 | 1032 | Open | native.waitForExit().catch((cleanupError: unknown) => { |
| 978 | 1039,6 | Open | assertStillValid: () => { assertLocalCurrent(); registration?.assertCurrent(); }, |
| 1058 | 1124 | Open | if (!spec.prepareMxcChild) throw error; |
| 1070 | 1136 | Open | if (spec.prepareMxcChild) { |
| 1078 | 1144 | Open | if (spec.prepareMxcChild) nativeFactories.add(factory); |

## `src/plugins/runtime/index.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 2749 | 2750,3 | Host-only | Adds host routing to a handler, preserving the ordinary arm verbatim |

## `src/sandbox/wrap-bundled-command.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 243 | 245,4 | Open | readonly assertStillValid?: () => void; |
| 294 | 302 | Open | assertStillValid: () => { |
| 296 | 304 | Open | input.assertStillValid?.(); |
| 631 | 639,21 | Open | interface HolderStaging { readonly root: string; readonly home: string; readonly temp: string } |
| 674 | 703,4 | Open | for (const directory of [root, home, temp]) mkdirSync(directory); |
| 693 | 725 | Open | return Object.freeze({ root, home, temp }); |
| 869 | 901,7 | Open | readonly assertStillValid?: () => void; |
| 901,11 | 940,14 | Open | if (!isMxcExtensionBackendSelected()) throw new MxcProcessContractError('${input.label}: the extensi |
| 913 | 955,23 | Open | return { root: staging.root, home: staging.home, temp: staging.temp, release: () => removeHolderStag |
| 918,9 | 981,0 | Open | if (!isHolderStartRouted(input.egressOwner)) throw new MxcProcessContractError('${input.label}: the  |
| 928,3 | 983,16 | Open | for (const file of posixLaunch?.files ?? [executable]) assertExecutableAdmissible(file, input.allowW |
| 935,2 | 1003 | Open | let spawned: Awaited<ReturnType<typeof spawnMxcConfinedChild>>; |

## `src/shared/dlp.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 53 | 53 | Host-only | Desktop owner context or host authorization at ingress |

## `src/shared/permissions-events.ts`

Approval or turn integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 37 | 37,9 | Host-only | Trusted start schema, ask or approval rendering |
| 56 | 65 | Host-only | Trusted start schema, ask or approval rendering |
| 59 | 68,10 | Open | rows.push({ id, label, kind: kind as ExtensionStartApprovalRow["kind"], cause }); |
| 64 | 82 | Host-only | Trusted start schema, ask or approval rendering |
| 69 | 87 | Host-only | Trusted start schema, ask or approval rendering |

## `src/ui/renderer/components/permissions/ExtensionStartApprovalCard.tsx`

Approval or turn integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 60 | 72 | Host-only | Trusted start schema, ask or approval rendering |
| 84 | 97,22 | Host-only | Trusted start schema, ask or approval rendering |
| 95 | 129 | Host-only | Trusted start schema, ask or approval rendering |
