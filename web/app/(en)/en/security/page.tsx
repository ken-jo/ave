import { FeatureView } from "@/components/feature";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("en", "security");

export default function Page() {
  return <FeatureView locale="en" feature="security" />;
}
