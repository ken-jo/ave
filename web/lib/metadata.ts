import type { Metadata } from "next";
import type { DocPage } from "./docs";
import { featurePage } from "./features";
import { href, type Locale } from "./i18n";
import { page, PATHS } from "./nav";
import { pagesCopy } from "./pages";

function alternates(locale: Locale, path: string) {
  return { canonical: href(locale, path), languages: { ko: path, en: href("en", path) } };
}

export function pageMetadata(locale: Locale, key: keyof typeof PATHS): Metadata {
  const links = alternates(locale, PATHS[key]);
  if (key === "home") return { alternates: links };
  const meta = key === "docs" || key === "download" || key === "changelog"
    ? { title: page(locale, key).label, description: pagesCopy(locale)[key].lead }
    : featurePage(locale, key).meta;
  return { ...meta, alternates: links };
}

export function guideMetadata(locale: Locale, guide: DocPage): Metadata {
  return {
    title: guide.title,
    description: guide.summary,
    alternates: alternates(locale, `/docs/${guide.slug}/`),
  };
}
