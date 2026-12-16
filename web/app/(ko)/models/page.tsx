import { FeatureView } from "@/components/feature";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("ko", "models");

export default function Page() {
  return <FeatureView locale="ko" feature="models" />;
}
