# Windows ordinary-route delta ledger

Baseline `b06e62407`. The original inventory covers every zero-context hunk that removes or replaces a line in an existing production file under `src/`. It includes adjacent approval and turn integration. Test fixtures, docs, new files and additive-only hunks are outside the inventory.

`Before` and `After` show starting line and count. `Neutral by parity` identifies evidence in `src/permissions/__tests__/windows-ordinary-parity.test.ts` and states the observed scope where the trace uses a substitute. `Host-only` identifies an effect limited to trusted-host eligibility, construction or approval, or an extraction that leaves the original ordinary operation intact. `Reverted` retains an inventory row for a restored baseline range. `Open` records the exact ordinary behavior that still requires a pinned trace or a safe restoration of main.


Of the 135 hunks open at the start of this pass, 22 were reverted, 71 traced, and 42 classified as host-only. 0 remain open. Across all 202 historical hunks, 99 have scoped parity evidence, 81 are host-only, 22 are reverted, and 0 are open.

Reproduce the live inventory with `git diff --no-renames --unified=0 b06e62407 HEAD -- src`. Skip test paths and zero-length old ranges. An em dash means the old range is absent. Every other coordinate pair occurs exactly once in the live diff.

## `src/boot/steps/sandbox-init.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 9 | 9 | Host-only | Registers refusal metadata for trusted-host classification. The ordinary release-gate reader still sees no admission record. |
| 56 | 56,4 | Host-only | Registers refusal metadata for trusted-host classification. The ordinary release-gate reader still sees no admission record. |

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
| 193 | 200 | Host-only | Adds the activation-current callback for trusted hook definition capture. The projection key uses the same owner fields. |
| 357 | 364 | Host-only | Adds the activation-current callback for trusted hook definition capture. The projection key uses the same owner fields. |
| 400 | 407 | Host-only | Adds the activation-current callback for trusted hook definition capture. The projection key uses the same owner fields. |
| 450 | 457 | Host-only | Adds the activation-current callback for trusted hook definition capture. The projection key uses the same owner fields. |
| 511,2 | 518 | Host-only | Adds the activation-current callback for trusted hook definition capture. The projection key uses the same owner fields. |

## `src/hooks/script-hook-runner.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 300,3 | 305,2 | Neutral by parity | P1 bundled plugin command hook with legacy, account and MXC. Captured configured and plugin-owned variables at launch. |
| 357 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 363,20 | 376,0 | Neutral by parity | P1 user and plugin command hooks and bundled plugin command hook route traces. P3 hook ranked refusal. Scope is routing, result and target creation. |
| 390 | 384 | Host-only | Adds an unconfined holder to a type |
| 417,25 | 411,89 | Neutral by parity | P1 user and plugin command hooks and bundled plugin command hook route traces. P3 hook ranked refusal. Scope is routing, result and target creation. |
| 463 | 524 | Neutral by parity | P1 user and plugin command hooks and bundled plugin command hook route traces. P3 hook ranked refusal. Scope is routing, result and target creation. |
| 504 | 565 | Neutral by parity | P7 ordinary account and legacy hooks cancel after creation, matching the stop, close and returned refusal. |
| 509 | 570 | Neutral by parity | P7 ordinary user account hook changes shell policy after creation and matches stop, grant release and refusal. |
| 517 | 578 | Neutral by parity | P7 ordinary account hook invalidates its definition after creation and matches stop, grant release and refusal. |
| 532 | 593 | Neutral by parity | P1 user and plugin command hooks and bundled plugin command hook route traces. P3 hook ranked refusal. Scope is routing, result and target creation. |
| 562 | 624 | Neutral by parity | P7 ordinary account and legacy hooks cancel after creation, matching the stop, close and returned refusal. |
| 639,2 | 701,4 | Neutral by parity | P7 ordinary legacy hook timeout and input-write failure match stop, close and returned refusal. |
| 676 | 740 | Neutral by parity | P7 ordinary legacy hook timeout and input-write failure match stop, close and returned refusal. |
| 688 | 752,4 | Neutral by parity | P1 bundled MXC plugin command hook. Scope is successful holder release and close. Failed/cancelled ownership paths are tracked separately. |
| 691,2 | 758,4 | Neutral by parity | P1 bundled MXC plugin command hook. Scope is successful holder release and close. Failed/cancelled ownership paths are tracked separately. |
| 861 | 930 | Host-only | Adds an unconfined holder to a type |
| 883 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 923 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |

## `src/lib/permission-log.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 1 | 1 | Host-only | Desktop owner context or host authorization at ingress |

## `src/marketplace/app/mcp-installer.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 328 | 341 | Host-only | Carries the already validated digest and an unused-until-trusted recheck. The ordinary wrapper still returns the same root after the same digest and directory checks. |
| 330 | 343 | Host-only | Carries the already validated digest and an unused-until-trusted recheck. The ordinary wrapper still returns the same root after the same digest and directory checks. |
| 342,2 | 355,8 | Host-only | Carries the already validated digest and an unused-until-trusted recheck. The ordinary wrapper still returns the same root after the same digest and directory checks. |
| 387 | 411,4 | Host-only | Carries the already validated digest and an unused-until-trusted recheck. The ordinary wrapper still returns the same root after the same digest and directory checks. |

## `src/marketplace/content/agent-plugin-mcp-runtime.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 287,3 | 287,7 | Host-only | Adds trusted-takeover generation and admission callbacks. Ordinary retries pass the original owner, target and signal with the callback absent. |
| 388 | 392,2 | Host-only | Adds trusted-takeover generation and admission callbacks. Ordinary retries pass the original owner, target and signal with the callback absent. |
| 392 | 397 | Host-only | Adds trusted-takeover generation and admission callbacks. Ordinary retries pass the original owner, target and signal with the callback absent. |
| 396 | 401,2 | Host-only | Adds trusted-takeover generation and admission callbacks. Ordinary retries pass the original owner, target and signal with the callback absent. |
| 404 | 410,2 | Host-only | Adds trusted-takeover generation and admission callbacks. Ordinary retries pass the original owner, target and signal with the callback absent. |

## `src/mcp/mcp-client.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 490 | 509,5 | Neutral by parity | P1 user and bundled MCP route traces and P3 ranked MCP refusal. Scope is route selection, first publication and class/code at the exercised seam. |
| 1192 | 1215,3 | Neutral by parity | MXC lost release quarantines only its runtime ID |
| 1776 | 1800,0 | Neutral by parity | P6 lost release quarantines only its runtime ID and ordinary MCP waits for the holder after startup cancellation. |
| 1780 | 1804 | Host-only | Adds an unconfined holder to a type |
| 1806 | 1835,0 | Neutral by parity | P1 user and bundled MCP route traces and P3 ranked MCP refusal. Scope is route selection, first publication and class/code at the exercised seam. |
| 1851,8 | 1887,49 | Neutral by parity | P1 user and bundled MCP route traces and P3 ranked MCP refusal. Scope is route selection, first publication and class/code at the exercised seam. |
| 1864,2 | 1947,2 | Neutral by parity | P1 user and bundled MCP route traces and P3 ranked MCP refusal. Scope is route selection, first publication and class/code at the exercised seam. |
| 1886 | 1978 | Neutral by parity | User stdio reconnect and bundled stdio replacement |
| 1892 | 1984 | Neutral by parity | User stdio reconnect and bundled stdio replacement |
| 2016 | 2116 | Neutral by parity | P1 user and bundled MCP route traces and P3 ranked MCP refusal. Scope is route selection, first publication and class/code at the exercised seam. |
| 2020 | 2120,2 | Neutral by parity | P1 user and bundled MCP route traces and P3 ranked MCP refusal. Scope is route selection, first publication and class/code at the exercised seam. |
| 2027 | 2128,2 | Neutral by parity | MXC lost release quarantines only its runtime ID |
| 2034 | 2136 | Neutral by parity | P1 user and bundled MCP route traces and P3 ranked MCP refusal. Scope is route selection, first publication and class/code at the exercised seam. |
| 2046 | 2148,8 | Neutral by parity | P1 user and bundled MCP route traces and P3 ranked MCP refusal. Scope is route selection, first publication and class/code at the exercised seam. |
| 2070 | 2187 | Host-only | Adds an unconfined holder to a type |
| 2086 | 2203 | Neutral by parity | MXC lost release quarantines only its runtime ID |
| 2097 | 2214,7 | Neutral by parity | MXC lost release quarantines only its runtime ID |
| 2099,3 | 2222,3 | Neutral by parity | MXC lost release quarantines only its runtime ID |
| 2108 | 2234,0 | Neutral by parity | P6 lost release quarantines only its runtime ID and ordinary MCP waits for the holder after startup cancellation. |
| 2160,3 | 2286,4 | Neutral by parity | Ordinary MCP waits for the MXC holder after startup cancellation |
| 2185 | 2312 | Neutral by parity | User stdio reconnect and bundled stdio replacement |
| 2200 | 2326,0 | Neutral by parity | P1 user and bundled MCP route traces and P3 ranked MCP refusal. Scope is route selection, first publication and class/code at the exercised seam. |

## `src/mcp/mcp-manager.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 8 | 9 | Host-only | Passes verified package metadata into trusted definition capture. Ordinary startup keeps the returned root and the existing selection checks. |
| 199,2 | 200,2 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 208 | 209 | Neutral by parity | P2 local bundled deferred reconnect exercises the ordinary pending entry, successful retry and cleanup. Additional replacement is conditional on an actual trusted entry. |
| 280 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 762 | 764 | Host-only | The incumbent can be cleared here only if the trusted retirement callback already removed it. |
| 776,2 | 778,2 | Host-only | Passes verified package metadata into trusted definition capture. Ordinary startup keeps the returned root and the existing selection checks. |
| 900 | 917,3 | Host-only | Adds host routing to a handler, preserving the ordinary arm verbatim |
| 1352 | 1375 | Neutral by parity | P1 bundled stdio account connect and reconnect through the ordinary manager, and P2 candidate-first local bundled MXC trace. |
| 1362 | 1385 | Host-only | Adds the optional trusted takeover check. Ordinary callers keep the same local admission token, target selection and start/reconnect checks. |
| 1381 | 1405 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1395 | 1420 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1398,2 | 1423,4 | Neutral by parity | P2 local bundled deferred reconnect exercises the ordinary pending entry, successful retry and cleanup. Additional replacement is conditional on an actual trusted entry. |
| 1401,2 | 1428,2 | Neutral by parity | P2 local bundled deferred reconnect exercises the ordinary pending entry, successful retry and cleanup. Additional replacement is conditional on an actual trusted entry. |
| 1405,2 | 1432,2 | Neutral by parity | P2 local bundled deferred reconnect exercises the ordinary pending entry, successful retry and cleanup. Additional replacement is conditional on an actual trusted entry. |
| 1415 | 1442,7 | Host-only | Adds the optional trusted takeover check. Ordinary callers keep the same local admission token, target selection and start/reconnect checks. |
| 1419 | 1452 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1422,6 | 1455,4 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1431 | 1462 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1442 | 1473 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1500 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 1504 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 1537 | 1568,3 | Host-only | Adds the optional trusted takeover check. Ordinary callers keep the same local admission token, target selection and start/reconnect checks. |
| 1540,2 | 1573,3 | Host-only | Adds the optional trusted takeover check. Ordinary callers keep the same local admission token, target selection and start/reconnect checks. |
| 1586 | 1683 | Neutral by parity | P2 local bundled deferred reconnect exercises the ordinary pending entry, successful retry and cleanup. Additional replacement is conditional on an actual trusted entry. |
| 1589 | 1686 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1628,2 | 1729,2 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1700,2 | 1801,7 | Neutral by parity | Bundled stdio deferred reconnect to MXC |
| 1703,2 | 1809,2 | Neutral by parity | P2 local bundled deferred reconnect exercises the ordinary pending entry, successful retry and cleanup. Additional replacement is conditional on an actual trusted entry. |
| 1816 | 1922 | Neutral by parity | P2 local bundled deferred reconnect exercises the ordinary pending entry, successful retry and cleanup. Additional replacement is conditional on an actual trusted entry. |
| 1829 | 1935 | Neutral by parity | P2 local bundled deferred reconnect exercises the ordinary pending entry, successful retry and cleanup. Additional replacement is conditional on an actual trusted entry. |
| 1898 | 2004 | Neutral by parity | P2 local bundled deferred reconnect exercises the ordinary pending entry, successful retry and cleanup. Additional replacement is conditional on an actual trusted entry. |

## `src/mcp/portable-launcher.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 11 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |

## `src/permissions/approval-gate.ts`

Approval or turn integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 662 | 663,2 | Host-only | Only trusted rows gain the third answer. Ordinary rows retain the same yes/no agreement requirement. |
| 2082,3 | 2087,2 | Host-only | Trusted start schema, ask or approval rendering |
| 2131 | 2135 | Host-only | Trusted start schema, ask or approval rendering |
| 2138 | 2142 | Host-only | Trusted start schema, ask or approval rendering |
| 2553 | 2559 | Host-only | Trusted start schema, ask or approval rendering |

## `src/permissions/asrt-sandbox.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 1010,2 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 1041 | 1053,4 | Host-only | Lazy configured-deny metadata is read only for opt-in protected-name classification. Ordinary rank inputs use main's admitted floor. |
| 2090 | 2111 | Host-only | Desktop owner context or host authorization at ingress |

## `src/permissions/confined-child.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 47,4 | 49,5 | Host-only | Additional symbols feed the trusted-host classifier and preflight. Ordinary still invokes the original ranker, evidence watch and lifetime registration. |
| 59 | 64 | Host-only | Additional symbols feed the trusted-host classifier and preflight. Ordinary still invokes the original ranker, evidence watch and lifetime registration. |
| 67 | 72 | Host-only | Additional symbols feed the trusted-host classifier and preflight. Ordinary still invokes the original ranker, evidence watch and lifetime registration. |
| 149 | 154 | Neutral by parity | P7 ordinary account holder runs the real wrapper and confined-child adapter, observing caller checks, subprocess invocation and authenticated target request. P1 also traces legacy starts. L6 covers cancellation at the ownership guard. |
| 364,2 | 381,5 | Neutral by parity | P3 ranked entry-child, MCP and hook reach real role admission and the ranked denial. Extra invocation serves protected-name preflight. |
| 484 | 504,2 | Neutral by parity | P3 M/H/entry-child ranked refusal captures the ordinary error and paths with the supervisor present and missing. P6 also checks deny origin. |
| 520 | 543,4 | Neutral by parity | P3 M/H/entry-child ranked refusal captures the ordinary error and paths with the supervisor present and missing. P6 also checks deny origin. |
| 529 | 555 | Neutral by parity | P3 M/H/entry-child ranked refusal captures the ordinary error and paths with the supervisor present and missing. P6 also checks deny origin. |
| 546 | 573,3 | Neutral by parity | P3 M/H/entry-child ranked refusal captures the ordinary error and paths with the supervisor present and missing. P6 also checks deny origin. |
| 560,2 | 589,4 | Neutral by parity | P3 M/H/entry-child ranked refusal captures the ordinary error and paths with the supervisor present and missing. P6 also checks deny origin. |
| 570,2 | 601,55 | Host-only | The holder check was factored to run in the trusted-only preflight as well. The ordinary path still reserves the identity at native preparation. |
| 632 | 716 | Neutral by parity | P7 direct, bundled and caller-level MCP holder traces run real shared MXC preparation, the create callback and release at the simulated native boundary. The bundled trace records caller checks and the MCP trace checks tools and release through the actual transport. |
| 634 | 718 | Neutral by parity | P7 direct, bundled and caller-level MCP holder traces run real shared MXC preparation, the create callback and release at the simulated native boundary. The bundled trace records caller checks and the MCP trace checks tools and release through the actual transport. |
| 729,10 | 813 | Neutral by parity | P7 direct, bundled and caller-level MCP holder traces run real shared MXC preparation, the create callback and release at the simulated native boundary. The bundled trace records caller checks and the MCP trace checks tools and release through the actual transport. |
| 740,2 | 815,2 | Neutral by parity | P7 direct, bundled and caller-level MCP holder traces run real shared MXC preparation, the create callback and release at the simulated native boundary. The bundled trace records caller checks and the MCP trace checks tools and release through the actual transport. |
| 759 | 843 | Neutral by parity | P7 direct, bundled and caller-level MCP holder traces run real shared MXC preparation, the create callback and release at the simulated native boundary. The bundled trace records caller checks and the MCP trace checks tools and release through the actual transport. |
| 767 | 851 | Neutral by parity | P7 direct, bundled and caller-level MCP holder traces run real shared MXC preparation, the create callback and release at the simulated native boundary. The bundled trace records caller checks and the MCP trace checks tools and release through the actual transport. |
| 770 | 854,12 | Neutral by parity | P7 direct, bundled and caller-level MCP holder traces run real shared MXC preparation, the create callback and release at the simulated native boundary. The bundled trace records caller checks and the MCP trace checks tools and release through the actual transport. |
| 863,2 | 958,2 | Neutral by parity | P7 ordinary account holder runs the real wrapper and confined-child adapter, observing caller checks, subprocess invocation and authenticated target request. P1 also traces legacy starts. L6 covers cancellation at the ownership guard. |
| 882 | 977 | Neutral by parity | P7 ordinary account holder runs the real wrapper and confined-child adapter, observing caller checks, subprocess invocation and authenticated target request. P1 also traces legacy starts. L6 covers cancellation at the ownership guard. |
| 902 | 997,2 | Neutral by parity | P7 ordinary account holder runs the real wrapper and confined-child adapter, observing caller checks, subprocess invocation and authenticated target request. P1 also traces legacy starts. L6 covers cancellation at the ownership guard. |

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
| 42 | 46,4 | Host-only | Expiry is supplied only when authorizing trusted launch. Trusted-only card answers cannot settle an ordinary row. |
| 44 | 51 | Host-only | Expiry is supplied only when authorizing trusted launch. Trusted-only card answers cannot settle an ordinary row. |
| 47 | 54 | Host-only | Expiry is supplied only when authorizing trusted launch. Trusted-only card answers cannot settle an ordinary row. |
| 69 | 76,2 | Host-only | Expiry is supplied only when authorizing trusted launch. Trusted-only card answers cannot settle an ordinary row. |
| 140 | 150 | Host-only | Trusted start schema, ask or approval rendering |
| 346 | 441 | Host-only | Expiry is supplied only when authorizing trusted launch. Trusted-only card answers cannot settle an ordinary row. |
| 409 | 518,2 | Neutral by parity | User and bundled stdio deferred reconnect to MXC |
| 411 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |

## `src/permissions/launcher-environment.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 29 | 29 | Host-only | Desktop owner context or host authorization at ingress |

## `src/permissions/mxc-extension-process.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 4 | 4 | Neutral by parity | P6 supervisor state preparation snapshots environment, mkdir side effect, and error codes. Additional imports serve protected-name preflight. |
| 16,5 | 16,6 | Neutral by parity | P6 supervisor state preparation snapshots environment, mkdir side effect, and error codes. Additional imports serve protected-name preflight. |
| 353,2 | 355 | Neutral by parity | P6 supervisor state preparation snapshots environment, mkdir side effect, and error codes. Additional imports serve protected-name preflight. |
| 365 | 365,0 | Neutral by parity | P6 supervisor state preparation snapshots environment, mkdir side effect, and error codes. Additional imports serve protected-name preflight. |
| 374,5 | 436 | Host-only | The ordinary spawn uses the same resource resolver, path list and cwd. Extraction additionally gives protected-name preflight the same calculations without spawning. |
| 401,6 | 459,2 | Host-only | The ordinary spawn uses the same resource resolver, path list and cwd. Extraction additionally gives protected-name preflight the same calculations without spawning. |
| 410 | 464 | Host-only | The ordinary spawn uses the same resource resolver, path list and cwd. Extraction additionally gives protected-name preflight the same calculations without spawning. |

## `src/permissions/mxc-holder-lifetime.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 37,2 | 42 | Neutral by parity | P6 ordinary holder lifetime verifies that concurrent release calls share one cleanup and report its success or failure. |
| 40 | 44,8 | Neutral by parity | P6 ordinary holder lifetime verifies that concurrent release calls share one cleanup and report its success or failure. |
| 42 | 53 | Neutral by parity | P6 ordinary holder lifetime verifies that concurrent release calls share one cleanup and report its success or failure. |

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
| 189,7 | 190 | Neutral by parity | P6 ordinary MXC supervisor rejects unsupported architecture and runtime before native loading. |

## `src/permissions/mxc-supervisor-transport.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 3 | 3,11 | Neutral by parity | P6 ordinary MXC supervisor rejects unsupported architecture and runtime through the shared check. |

## `src/permissions/mxc-windows.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 577 | 579,4 | Host-only | Typed backend evidence consumed by host eligibility |
| 1255 | 1263 | Neutral by parity | Ordinary MXC deny ranking and provenance |
| 1403,2 | 1412,2 | Neutral by parity | Ordinary MXC deny ranking and provenance |
| 1410 | 1419,5 | Neutral by parity | P6 ordinary MXC deny ranking and provenance plus P3 ranked caller refusals. Scope is admitted deny/covering grant output and origin. |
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
| 261,29 | 297 | Host-only | Ordinary claim calls the extracted check at the original point. The extra pre-allocation caller supplies the trusted-only classification proof. |

## `src/plugins/isolation/child-loopback-link.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 479 | 485,10 | Neutral by parity | P7 ordinary account relay compares authenticated request and input forwarding plus invalid-announcement cleanup. L6 exercises the new cancellation guard. |
| 482,5 | 497 | Neutral by parity | P7 ordinary account relay compares authenticated request and input forwarding plus invalid-announcement cleanup. L6 exercises the new cancellation guard. |

## `src/plugins/isolation/mxc-plugin-child.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 34 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 44 | 46 | Host-only | Adds an unconfined holder to a type |
| 53 | 55 | Host-only | Adds an unconfined holder to a type |
| 206,2 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 210 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 233,2 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 240 | 243,6 | Neutral by parity | P3 entry-child crosses its real rank/ownership adapter and P1 verifies success at the injected holder seam. The request extension is trusted-only. |

## `src/plugins/isolation/out-of-process-plugin.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 94 | 99,3 | Neutral by parity | P1 plugin-child entry/process route traces and P3 ranked entry/process refusal. Scope is route, result and creates. |
| 870,5 | 897,8 | Neutral by parity | Entry/process plugin child ordinary traces |
| 934 | 964 | Neutral by parity | Entry/process plugin child ordinary traces |
| 944,16 | 974 | Neutral by parity | P1 plugin-child entry/process route traces and P3 ranked entry/process refusal. Scope is route, result and creates. |
| 971 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 978 | 1039,6 | Neutral by parity | P1 plugin-child entry/process route traces and P3 ranked entry/process refusal. Scope is route, result and creates. |
| 1058 | 1124 | Host-only | Uses the dispatcher's managed adapter result. A configured ordinary MXC child still uses the managed path. The differentiating case is a trusted-platform entry candidate without an MXC prepare callback. |
| 1070 | 1136 | Host-only | Uses the dispatcher's managed adapter result. A configured ordinary MXC child still uses the managed path. The differentiating case is a trusted-platform entry candidate without an MXC prepare callback. |
| 1078 | 1144 | Host-only | Preserves ordinary registration for MXC factories and also registers Windows trusted-candidate factories. |

## `src/plugins/runtime/index.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 2749 | 2750,3 | Host-only | Adds host routing to a handler, preserving the ordinary arm verbatim |

## `src/sandbox/wrap-bundled-command.ts`

Ordinary route or adjacent launch integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 243 | 245,4 | Neutral by parity | P7 ordinary account holder verifies grant acquisition, caller checks at startup, authenticated request delivery and grant release through this wrapper. |
| 294 | 302 | Neutral by parity | P7 ordinary account holder verifies grant acquisition, caller checks at startup, authenticated request delivery and grant release through this wrapper. |
| 296 | 304 | Neutral by parity | P7 ordinary account holder verifies grant acquisition, caller checks at startup, authenticated request delivery and grant release through this wrapper. |
| 631 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 674 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 693 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 869 | 877,7 | Neutral by parity | P7 ordinary bundled and MCP holder traces cross the actual launcher and shared native admission callback. The bundled test records caller checks. |
| 901,11 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 913 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 918,9 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 928,3 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |
| 935,2 | — | Reverted | Pinned-main lines restored. This old range is absent from the current zero-context diff. |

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
| 59 | 68,10 | Host-only | Adds validated disclosure for trusted rows. An ordinary row is emitted with the same four fields. |
| 64 | 82 | Host-only | Trusted start schema, ask or approval rendering |
| 69 | 87 | Host-only | Trusted start schema, ask or approval rendering |

## `src/ui/renderer/components/permissions/ExtensionStartApprovalCard.tsx`

Approval or turn integration.

| Before | After | Disposition | Evidence or review location |
| --- | --- | --- | --- |
| 60 | 72 | Host-only | Trusted start schema, ask or approval rendering |
| 84 | 97,22 | Host-only | Trusted start schema, ask or approval rendering |
| 95 | 129 | Host-only | Trusted start schema, ask or approval rendering |
