import { ChangelogPage } from "@/components/changelog";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("en", "changelog");

export default function Page() {
  return <ChangelogPage locale="en" />;
}
