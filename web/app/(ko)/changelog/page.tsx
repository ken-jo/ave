import { Footer, Header } from "@/components/chrome";
import { ChangelogPage } from "@/components/changelog";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("ko", "changelog");

export default function Page() {
  return (
    <>
      <Header locale="ko" path="/changelog/" />
      <ChangelogPage locale="ko" />
      <Footer locale="ko" path="/changelog/" />
    </>
  );
}
