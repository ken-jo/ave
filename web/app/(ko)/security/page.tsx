import { FeatureView } from "@/components/feature";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("ko", "security");

export default function Page() {
  return <FeatureView locale="ko" feature="security" />;
}
