/** The MCP part of the install window: what the press approves, whole for an install and as old beside new for an update. */
import { Fragment, type ReactNode } from "react";
import { useTranslation } from "../../../../i18n/react.js";
import type { McpInstallReviewView, McpRuntimeView } from "../../../../shared/git-marketplace.js";
import { ReviewSection } from "./ReviewSection.js";

type Translate = ReturnType<typeof useTranslation>["t"];
/** Tokens per line; a line break or a space is never part of the value. */
type Lines = string[][];

/** Characters that draw nothing or reorder the text around them. */
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu;
const visible = (text: string): string => text.replace(UNSEEN, (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`);
const quoted = (text: string): string => visible(JSON.stringify(text));
const word = (text: string): string => text === "" || /[\s"'`]/u.test(text) || visible(text) !== text ? quoted(text) : text;

function describe(runtime: McpRuntimeView, t: Translate): Array<{ id: string; title: string; lines: Lines }> {
  const { signIn } = runtime;
  const kind = signIn.kind === "api-key" ? "gitMarketplace.mcp.apiKey" : signIn.kind === "sso" ? "gitMarketplace.mcp.sso"
    : signIn.kind === "oauth" ? "gitMarketplace.mcp.oauth" : "gitMarketplace.mcp.nothing";
  return [
    runtime.transport === "http"
      ? { id: "address", title: t("gitMarketplace.mcp.address"), lines: [[word(runtime.url ?? "")]] }
      : { id: "command", title: t("gitMarketplace.review.willRun"), lines: [[runtime.command ?? "", ...runtime.args].map(word)] },
    { id: "env", title: t("gitMarketplace.mcp.fixedEnv"), lines: runtime.env.map(({ name, value }) => [`${word(name)}=${quoted(value)}`]) },
    { id: "sign-in", title: t("gitMarketplace.mcp.signIn"), lines: signIn.kind === "none" && signIn.keyName === null && signIn.settings.length === 0 ? [] : [
      [t(kind), ...(signIn.keyName === null ? [] : [word(signIn.keyName)])],
      ...signIn.settings.map(({ name, value }) => [`${name}:`, ...value.map(word)]),
    ] },
    { id: "network", title: t("gitMarketplace.mcp.network"), lines: runtime.privateNetworks ? [[t("gitMarketplace.mcp.privateNetworks")]] : [] },
    { id: "data", title: t("gitMarketplace.mcp.dataFolder"), lines: runtime.usesDataDir ? [["$DATA_DIR"]] : [] },
  ];
}

/** Whether a token is new to its side or stands elsewhere among the tokens both sides have. */
function changedTokens(lines: Lines, other: Lines): boolean[] {
  const own = new Set(lines.flat()), known = new Set(other.flat());
  const shared = other.flat().filter((token) => own.has(token));
  let place = 0;
  return lines.flat().map((token) => !known.has(token) || shared[place++] !== token);
}

function Code({ lines, other }: { lines: Lines; other?: Lines }) {
  const { t } = useTranslation();
  const changed = other && changedTokens(lines, other);
  return (
    <code className="block break-all rounded-md bg-muted px-2 py-1.5 font-mono text-micro">
      {lines.length === 0 && t("gitMarketplace.mcp.nothing")}
      {lines.map((line, row) => (
        <span key={line.join(" ")} className="block">
          {line.map((token, index) => (
            <Fragment key={line.slice(0, index + 1).join(" ")}>{index > 0 && " "}{changed?.[lines.slice(0, row).flat().length + index] ? <strong className="font-semibold">{token}</strong> : token}</Fragment>
          ))}
        </span>
      ))}
    </code>
  );
}

/** What the press starts, in one sentence; it stands directly under the version. */
export function McpRunSentence({ review, update }: { review: McpInstallReviewView; update: boolean }) {
  const { t } = useTranslation();
  const key = review.isolation === null ? "gitMarketplace.mcp.runsElsewhere"
    : review.isolation === "on" ? "gitMarketplace.mcp.runsIsolated"
      : review.isolation === "blocked" ? "gitMarketplace.mcp.runsBlocked"
        // Where the press approves the server, it also answers for these starts.
        : review.isolation === "asks" && review.approves ? update ? "gitMarketplace.mcp.runsUnisolatedUpdate" : "gitMarketplace.mcp.runsUnisolated"
        : review.isolation === "asks" ? update ? "gitMarketplace.mcp.runsAsksUpdate" : "gitMarketplace.mcp.runsAsks"
          : update ? "gitMarketplace.mcp.runsOpenUpdate" : "gitMarketplace.mcp.runsOpen";
  return <p className="text-body-sm font-medium [word-break:keep-all]" data-testid="git-marketplace:mcp-runs">{t(key)}</p>;
}

export function McpInstallReview({ review }: { review: McpInstallReviewView }) {
  const { t } = useTranslation();
  const before = review.before && describe(review.before, t);
  const sections = describe(review.next, t).flatMap(({ id, title, lines }): ReactNode[] => {
    // A server that moves between a program and an address has its old line under the other name.
    const old = before?.find((item) => item.id === id)
      ?? before?.find((item) => (item.id === "address" || item.id === "command") && (id === "address" || id === "command"));
    const oldLines = old?.lines ?? [];
    const same = JSON.stringify(oldLines) === JSON.stringify(lines);
    if (before && !same) {
      return [(
        <ReviewSection key={id} title={title}>
          <div className="grid grid-cols-[auto_1fr] items-baseline gap-x-2 gap-y-1" data-testid={`git-marketplace:mcp:${id}`}>
            <span className="text-micro text-muted-foreground">{t("gitMarketplace.mcp.before")}</span><Code lines={oldLines} other={lines} />
            <span className="text-micro text-muted-foreground">{t("gitMarketplace.mcp.after")}</span><Code lines={lines} other={oldLines} />
          </div>
        </ReviewSection>
      )];
    }
    if (lines.length === 0 || review.changesOnly) return [];
    return [(
      <ReviewSection key={id} title={title}>
        <div className="space-y-1" data-testid={`git-marketplace:mcp:${id}`}>
          <Code lines={lines} />
          {id === "data" && <p className="text-micro text-muted-foreground">{t("gitMarketplace.mcp.dataDir")}</p>}
          {id === "sign-in" && review.next.signIn.kind !== "none" && <p className="text-micro text-muted-foreground">{t("gitMarketplace.mcp.signInLater")}</p>}
        </div>
      </ReviewSection>
    )];
  });
  return (
    <div className="space-y-3" data-testid="git-marketplace:mcp-runtime">
      {sections}
      {review.changesOnly && !review.changed && <p className="text-micro text-muted-foreground">{t("gitMarketplace.mcp.unchanged")}</p>}
    </div>
  );
}

/** Stands directly over the buttons. */
export function McpConsentLine({ review, update }: { review: McpInstallReviewView; update: boolean }) {
  const { t } = useTranslation();
  const keepsApproval = review.changesOnly && !review.changed;
  const text = [
    review.beforeUnknown && t("gitMarketplace.mcp.beforeUnknown"),
    review.needsReview && !keepsApproval && t("gitMarketplace.mcp.reviewLater"),
    review.approves && !keepsApproval && t(!update ? "gitMarketplace.mcp.installApproves"
      : review.changed ? "gitMarketplace.mcp.updateApproves" : "gitMarketplace.mcp.updateApprovesSame"),
  ].filter(Boolean).join(" ");
  return text && (
    <p className="border-t border-border/(--opacity-medium) pt-3 text-body-sm font-medium [word-break:keep-all]" data-testid="git-marketplace:mcp-consent">{text}</p>
  );
}
