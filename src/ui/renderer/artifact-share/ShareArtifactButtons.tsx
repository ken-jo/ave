import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import type { ArtifactShareContent } from "../../../shared/artifact-share.js";
import { artifactShareApi, openShareDialog } from "./share-store.js";

/** The two ways to share what a preview shows. `content` is read at the click. */
export function ShareArtifactButtons({ title, content }: { title: string; content: () => ArtifactShareContent | null }) {
  const { t } = useTranslation();
  if (!artifactShareApi()) return null;
  return (["private", "public"] as const).map((mode) => (
    <Button
      key={mode}
      type="button"
      size="sm"
      variant={mode === "private" ? "outline" : "ghost"}
      data-testid={`share-artifact-${mode}`}
      onClick={() => {
        const shown = content();
        if (shown) openShareDialog({ mode, title, content: shown });
      }}
    >
      {t(`artifactShare.${mode}Action`)}
    </Button>
  ));
}
