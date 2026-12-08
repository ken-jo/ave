# Third-Party Notices

Ave is proprietary software, Copyright (c) 2026 Ken Jo. All rights reserved
(see [LICENSE](./LICENSE)).
This file attributes third-party software that ships with, or is bundled into,
Ave distributions but is licensed separately from Ave itself. Listing a
component here does not change its license, nor relicense Ave.

---

## Agent Plugins manifest schema

- **File:** `schemas/agent-plugins-manifest.schema.json`
- **Source:** `agentplugins/agent-plugins-spec@6395e89`, `schemas/1.0.0/plugin.schema.json`
- **License:** [Apache License 2.0](resources/licenses/agent-plugins/LICENSE)

The schema is included verbatim.

---

## @anthropic-ai/sandbox-runtime

- **License:** Apache License, Version 2.0
- **Copyright:** © Anthropic PBC
- **Repository:** https://github.com/anthropic-experimental/sandbox-runtime
- **Full license text:** [Apache License 2.0](resources/licenses/sandbox-runtime/LICENSE)

Portions derived from @anthropic-ai/sandbox-runtime (Apache-2.0), under the
license text referenced above, and changed from the original:

- `src/permissions/egress-relay/address-set.ts`
- `src/permissions/egress-relay/domain-pattern.ts`
- `src/permissions/sandbox-path-spelling.ts`
- `src/permissions/sandbox-real-path.ts`
- `src/permissions/sandbox-config-types.ts`
- `src/permissions/windows-fs-policy.ts`
- `src/permissions/windows-glob-walk.ts`
- `src/permissions/linux-read-deny-glob.ts`
- `src/permissions/linux-read-deny-glob-pattern.ts`
- `src/permissions/egress-relay/destination.ts` (`formatAuthority`)

---

## models.dev model metadata

- **What is included:** a normalized subset of the models.dev model catalog
  (context and output limits, modalities, capability flags, reasoning
  controls, listed prices) for the providers Ave vendors map to, kept at
  `src/core/model-catalog/bundled-snapshot.json`. The generator input it is
  made from is `scripts/model-catalog/models-dev-input.json`; where and when
  that input was downloaded is in `scripts/model-catalog/models-dev-source.json`.
- **License:** MIT
- **Copyright:** Copyright (c) 2025 models.dev
- **Repository:** https://github.com/anomalyco/models.dev
- **Full license text:** reproduced below, also kept at
  `scripts/model-catalog/models-dev-LICENSE.txt` and carried inside the
  bundled snapshot's `license` field.

```text
MIT License

Copyright (c) 2025 models.dev

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Visual Studio Code (tree indent guides)

- **What is included:** source code adapted (not a dependency) from Visual
  Studio Code's tree widget into
  `src/ui/renderer/components/sidebar/tree-indent-guides.tsx`: the per-depth
  indent padding and per-ancestor indent-guide columns of
  `src/vs/base/browser/ui/tree/abstractTree.ts` (`TreeRenderer`,
  `_renderIndentGuides`) and the `.monaco-tl-indent` / `.indent-guide` rules of
  `src/vs/base/browser/ui/tree/media/tree.css`, rewritten for React and
  Tailwind. Read from `main` at commit
  `8bf7aa09e11308534151dbfebd787793455781ce` on 2026-11-05.
- **License:** MIT
- **Copyright:** Copyright (c) 2015 - present Microsoft Corporation
- **Repository:** https://github.com/microsoft/vscode
- **Full license text:** reproduced below.

```text
MIT License

Copyright (c) 2015 - present Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## microsoft/vscode (Code - OSS)

- **What is included:** source code ported (not a dependency) from Visual
  Studio Code (Code - OSS) and adapted to Ave's architecture. Each file below
  carries a header naming the VS Code path and commit it was adapted from.
- **Ave files that contain ported code:**
  - `src/tools/safe-env.ts` (`buildUserTerminalEnv`, from
    `src/vs/base/common/processes.ts`)
  - `src/ui/renderer/components/terminal-resize-debouncer.ts`
    (`TerminalResizeDebouncer`, from
    `src/vs/workbench/contrib/terminal/browser/terminalResizeDebouncer.ts`)
- **License:** MIT
- **Copyright:** Copyright (c) 2015 - present Microsoft Corporation
- **Repository:** https://github.com/microsoft/vscode
- **Full license text:** reproduced below.

```text
MIT License

Copyright (c) 2015 - present Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## xterm.js fit addon (`@xterm/addon-fit`)

- **What is included:** the host-measuring part of the addon's
  `proposeDimensions`, ported (in addition to the bundled package) and
  changed to divide by the width of one cell.
- **Ave files that contain ported code:**
  - `src/ui/renderer/components/terminal-fit.ts` (`terminalColumnsFor`, from
    `addons/addon-fit/src/FitAddon.ts`, package version 0.11.0)
- **License:** MIT
- **Repository:** https://github.com/xtermjs/xterm.js
- **Full license text:** reproduced below.

```text
Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## xterm.js serialize addon (`@xterm/addon-serialize`)

- **What is included:** the string serializer of `@xterm/addon-serialize`
  0.14.0 (`addons/addon-serialize/src/SerializeAddon.ts`), ported into the
  renderer: a host terminal tab serializes what its terminal shows, to be
  restored after a restart. Changed to write each cell's hyperlink and to
  end after the last row with content. The package itself is not bundled.
- **Ave files that contain ported code:**
  - `src/ui/renderer/components/terminal-serialize.ts`
- **Ave files that use the ported code:** `src/ui/renderer/components/live-terminal.ts`
- **License:** MIT (the package's `package.json` `license` field)
- **Repository:** https://github.com/xtermjs/xterm.js
- **Full license text:** reproduced below.

```text
Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

---

## microsoft/vscode (Code - OSS)

- **What is included:** source code ported (not a dependency) from the MIT
  licensed Code - OSS repository and adapted to Ave. Each file below carries a
  header naming the upstream paths and commit it was taken from. No Microsoft
  proprietary extension, Marketplace content, trademark or logo is included.
- **License:** MIT
- **Copyright:** Copyright (c) 2015 - present Microsoft Corporation
- **Repository:** https://github.com/microsoft/vscode
- **Ave files that contain ported code:**
  - `src/shared/lcs-diff.ts` (from `src/vs/base/common/diff/diff.ts`,
    `src/vs/base/common/diff/diffChange.ts`, `src/vs/base/common/hash.ts`,
    `src/vs/base/common/uint.ts`)
  - `src/ui/renderer/utils/list-keyboard-navigation.ts` (from
    `src/vs/base/browser/ui/list/listWidget.ts`)
- **Full license text:** reproduced below.

```text
MIT License

Copyright (c) 2015 - present Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## SheetJS Community Edition (`xlsx`)

- **Version:** 0.20.3 (pinned, exact; installed from the official tarball
  https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz with its integrity hash in
  `bun.lock`)
- **License:** Apache License, Version 2.0
- **Copyright:** Copyright (C) 2012-present SheetJS LLC
- **Repository:** https://git.sheetjs.com/sheetjs/sheetjs
- **Full license text:** https://www.apache.org/licenses/LICENSE-2.0 (also in
  the installed package at `node_modules/xlsx/LICENSE`)

Bundled into the main process to parse xlsx/xls/ods files for the side-panel
table preview. Ave does not modify SheetJS source files. Attribution notice
required by https://docs.sheetjs.com/docs/miscellany/license :

```text
SheetJS Community Edition -- https://sheetjs.com/

Copyright (C) 2012-present   SheetJS LLC

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

---

## Papa Parse

- **Version:** 5.7.0 (pinned, exact)
- **License:** MIT
- **Repository:** https://github.com/mholt/PapaParse

Bundled into the main process to parse CSV/TSV files for the side-panel table
preview.

```text
The MIT License (MIT)

Copyright (c) 2015 Matthew Holt

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

---

## react-data-grid

- **Version:** 7.0.0-beta.61 (pinned, exact)
- **License:** MIT
- **Repository:** https://github.com/adazzle/react-data-grid

Bundled into a lazily-loaded renderer chunk (with its stylesheet) as the
side-panel table preview grid.

```text
The MIT License (MIT)

Original work Copyright (c) 2014 Prometheus Research
Modified work Copyright 2015 Comcast

For the original source code please see https://github.com/prometheusresearch-archive/react-grid

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

---

## @microsoft/mxc-sdk runtime dependency inventory

- **Version:** 1.1.0 (MIT), including `mxc_ffi.dll` and `wslcsdk.dll`.
- **koffi:** 3.3.6 (MIT), including the matching `@koromix/koffi-win32-x64` or `@koromix/koffi-win32-arm64` native addon.
- **semver:** 7.8.5 (ISC).
- **node-pty:** 1.1.0 (MIT), shared with the existing terminal runtime; its winpty payload includes the MIT license in `winpty-LICENSE.txt`.

License texts and the native API header notices embedded by the FFI and terminal addons are included under `resources/licenses/mxc/`. Installed-byte hashes for the selected runtime artifacts are recorded in `src/permissions/mxc-launcher-pins.json`. Native packaged loading and dynamic DLL dependencies require verification on each target architecture.

---

## microsoft/vscode (Code - OSS)

- **Source:** `src/vs/base/common/filters.ts` and `src/vs/base/common/objects.ts` at commit `6659689e6b03ec062f5b7bcea9850b4c59045807`
- **Additional source:** `src/vs/platform/agentHost/node/chatContributions/worktreeGitLfs/worktreeGitLfsContribution.ts` at commit `0b25cc730fb3ae93e9a3d113634217fe28e4bafd`
- **License:** MIT
- **Ave files containing adapted code:**
  - `src/ui/renderer/settings-text-match.ts`
  - `src/ui/renderer/settings-modified.ts`
  - `src/work-board/workflow/stage-prompt.ts` (Git LFS pointer instruction)

```text
MIT License

Copyright (c) 2015 - present Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## microsoft/vscode (Code - OSS)
- **Source:** `src/vs/platform/agentHost/node/agentHostWorktreeCleanupService.ts` and `src/vs/platform/agentHost/node/agentHostWorktreeRemovalDatabase.ts` at commit `0b25cc730fb3ae93e9a3d113634217fe28e4bafd`
- **License:** MIT
- **Ave files containing adapted code:**
  - `src/work-board/workflow/stage-removal-retry.ts`
```text
MIT License

Copyright (c) 2015 - present Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
