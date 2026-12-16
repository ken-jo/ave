import { FeatureView } from "@/components/feature";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("en", "plugins");

export default function Page() {
  return <FeatureView locale="en" feature="plugins" />;
}
