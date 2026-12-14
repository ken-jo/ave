import { Home } from "@/components/home";
import { pageMetadata } from "@/lib/metadata";

export const metadata = pageMetadata("ko", "home");

export default function Page() {
  return <Home locale="ko" />;
}
