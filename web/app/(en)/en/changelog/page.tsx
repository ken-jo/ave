import { Footer, Header } from "@/components/chrome";
import { ChangelogPage } from "@/components/changelog";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("en", "changelog");

export default function Page() {
  return (
    <>
      <Header locale="en" path="/changelog/" />
      <ChangelogPage locale="en" />
      <Footer locale="en" path="/changelog/" />
    </>
  );
}
