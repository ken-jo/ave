import { DownloadView } from "@/components/download";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("en", "download");

export default function Page() {
  return <DownloadView locale="en" />;
}
