import { FeatureView } from "@/components/feature";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("ko", "plugins");

export default function Page() {
  return <FeatureView locale="ko" feature="plugins" />;
}
