import { DocsIndexView } from "@/components/docs";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("ko", "docs");

export default function Page() {
  return <DocsIndexView locale="ko" />;
}
