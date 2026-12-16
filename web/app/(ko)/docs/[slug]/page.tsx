import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DocView } from "@/components/docs";
import { guideMetadata } from "@/lib/metadata";
import { DOC_SLUGS, docPage } from "@/lib/docs";

export const dynamicParams = false;

export function generateStaticParams() {
  return DOC_SLUGS.map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const page = docPage("ko", slug);
  return page ? guideMetadata("ko", page) : {};
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const page = docPage("ko", slug);
  if (!page) notFound();
  return <DocView locale="ko" page={page} />;
}
