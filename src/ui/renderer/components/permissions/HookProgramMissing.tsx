import { useTranslation } from "../../../../i18n/react.js";
import type { MissingHookProgram } from "../../../../hooks/script-hook-types.js";
import { revealHiddenCharacters } from "../../../../shared/display-safe-text.js";

/** Under what a hook runs: its program is not on this computer. `inUse`: the hook is switched on, so what it checks is refused meanwhile. */
export function HookProgramMissing({ missing, inUse }: { missing: MissingHookProgram | undefined; inUse: boolean }) {
  const { t } = useTranslation();
  if (!missing) return null;
  return (
    <dd className="col-start-2 ave-mark-destructive" data-testid="hook-program-missing">
      {t(inUse && missing.guard ? "permissionsTab.hookProgramMissingBlocks" : "permissionsTab.hookProgramMissing",
        { program: revealHiddenCharacters(missing.program, { lineBreaks: true }) })}
    </dd>
  );
}
