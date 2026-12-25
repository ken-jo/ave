/** The MCP part of the install window: what the press approves, whole for an install and as old beside new for an update. */
import { Fragment, type ReactNode } from "react";
import { useTranslation } from "../../../../i18n/react.js";
import type { McpInstallReviewView, McpRuntimeView } from "../../../../shared/git-marketplace.js";
import { ReviewSection } from "./ReviewSection.js";

type Translate = ReturnType<typeof useTranslation>["t"];
/** Tokens per line; a line break or a space is never part of the value. */
type Lines = string[][];

/** Characters that draw nothing or reorder the text around them. */
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/gu;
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

function Code({ lines, other }: { lines: Lines; other?: Lines }) {
  const { t } = useTranslation();
  const known = other && new Set(other.flat());
  return (
    <code className="block break-all rounded-md bg-muted px-2 py-1.5 font-mono text-micro">
      {lines.length === 0 && t("gitMarketplace.mcp.nothing")}
      {lines.map((line) => (
        <span key={line.join(" ")} className="block">
          {line.map((token, index) => (
            <Fragment key={line.slice(0, index + 1).join(" ")}>{index > 0 && " "}{known && !known.has(token) ? <strong className="font-semibold">{token}</strong> : token}</Fragment>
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
      const has = (list: Lines, line: string[]) => list.some((item) => JSON.stringify(item) === JSON.stringify(line));
      const only = (list: Lines, other: Lines) => review.changesOnly && id === "env" ? list.filter((line) => !has(other, line)) : list;
      const from = only(oldLines, lines), to = only(lines, oldLines);
      return [(
        <ReviewSection key={id} title={title}>
          <div className="grid grid-cols-[auto_1fr] items-baseline gap-x-2 gap-y-1" data-testid={`git-marketplace:mcp:${id}`}>
            <span className="text-micro text-muted-foreground">{t("gitMarketplace.mcp.before")}</span><Code lines={from} other={to} />
            <span className="text-micro text-muted-foreground">{t("gitMarketplace.mcp.after")}</span><Code lines={to} other={from} />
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
  const key = review.beforeUnknown ? "gitMarketplace.mcp.beforeUnknown"
    : !review.approves || review.changesOnly && !review.changed ? null
      : !update ? "gitMarketplace.mcp.installApproves"
        : review.changed ? "gitMarketplace.mcp.updateApproves" : "gitMarketplace.mcp.updateApprovesSame";
  return key && (
    <p className="border-t border-border/(--opacity-medium) pt-3 text-body-sm font-medium [word-break:keep-all]" data-testid="git-marketplace:mcp-consent">{t(key)}</p>
  );
}
