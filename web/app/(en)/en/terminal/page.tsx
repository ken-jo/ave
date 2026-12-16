import { FeatureView } from "@/components/feature";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("en", "terminal");

export default function Page() {
  return <FeatureView locale="en" feature="terminal" />;
}
