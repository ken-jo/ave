import { DownloadView } from "@/components/download";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("ko", "download");

export default function Page() {
  return <DownloadView locale="ko" />;
}
