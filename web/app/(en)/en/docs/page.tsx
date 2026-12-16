import { DocsIndexView } from "@/components/docs";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("en", "docs");

export default function Page() {
  return <DocsIndexView locale="en" />;
}
