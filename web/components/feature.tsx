import { featurePage } from "@/lib/features";
import type { Locale } from "@/lib/i18n";
import { doc, FEATURE_DOC, nextAfter, page, PATHS, type Feature, type NavLink } from "@/lib/nav";
import { pagesCopy } from "@/lib/pages";
import { Bento, Facts, Faqs, NextSteps, Split } from "./blocks";
import { CatalogSection, ProviderList } from "./catalog";
import { Footer, Header } from "./chrome";
import { Frame, PreloadShot } from "./media";

/**
 * One feature page: hero shot, a split, a bento of real crops, an optional
 * second split (or the three ways to connect, on Models), questions, and the
 * next steps: the guide, the next feature, Download.
 */
export function FeatureView({ locale, feature }: { locale: Locale; feature: Feature }) {
  const c = featurePage(locale, feature);
  const ui = pagesCopy(locale).ui;
  const path = PATHS[feature];
  const following = nextAfter(feature);
  const nextItems: { link: NavLink; body: string }[] = [{ link: doc(locale, FEATURE_DOC[feature]), body: c.next.doc }];
  if (c.next.feature) nextItems.push({ link: page(locale, following), body: c.next.feature });
  if (feature === "terminal") {
    nextItems.push({ link: doc(locale, "permissions"), body: locale === "ko" ? "에이전트 셸 격리와 권한" : "Agent shell isolation and permissions" });
  }
  if (feature === "models") {
    nextItems.push({ link: doc(locale, "data"), body: locale === "ko" ? "모델 카탈로그 갱신 설정과 데이터 관리" : "Model catalog refresh and data settings" });
  }
  if (feature === "plugins") {
    nextItems.push({ link: doc(locale, "marketplace"), body: locale === "ko" ? "패키지 출처와 업데이트 정책" : "Package sources and update policies" });
  }
  if (feature === "security") {
    nextItems.push(
      { link: page(locale, "browser"), body: locale === "ko" ? "브라우저 탭 승인" : "Browser tab approvals" },
      { link: doc(locale, "plugins"), body: locale === "ko" ? "플러그인 격리와 네트워크 접근" : "Plugin isolation and network access" },
    );
  }
  nextItems.push({ link: page(locale, "download"), body: ui.downloadStep });
  return (
    <>
      <PreloadShot k={c.hero.pic.k} />
      <Header locale={locale} path={path} />
      <main id="main">
        <section className="hero" aria-labelledby="title">
          <div className="wrap">
            <div className="hero-copy">
              <p className="eyebrow">{c.hero.eyebrow}</p>
              <h1 id="title" className="h1">{c.hero.title}</h1>
              <p className="lead">{c.hero.lead}</p>
            </div>
            <div className="hero-media">
              <Frame pic={c.hero.pic} priority />
            </div>
          </div>
        </section>

        {c.ways ? (
          <section className="sec band" aria-labelledby="ways">
            <div className="wrap">
              <div className="sec-head">
                <h2 id="ways" className="h2">{c.ways.title}</h2>
                <p className="lead">{c.ways.body}</p>
              </div>
              <div className="choices">
                {c.ways.items.map((w) => (
                  <div key={w.tag} className="choice">
                    <p className="tag">{w.tag}</p>
                    <h3 className="h3">{w.title}</h3>
                    <ul>
                      {w.points.map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </div>
          </section>
        ) : null}

        {c.providers ? (
          <section className="sec" aria-labelledby="providers">
            <div className="wrap">
              <ProviderList locale={locale} copy={c.providers} />
            </div>
          </section>
        ) : null}

        <section className={c.ways ? "sec" : "sec band"} aria-labelledby="first">
          <div className="wrap">
            <Split id="first" block={c.first} />
          </div>
        </section>

        <section className={c.ways ? "sec band" : "sec"} aria-labelledby="grid">
          <div className="wrap">
            <Bento id="grid" block={c.grid} />
          </div>
        </section>

        {c.catalog ? (
          <section className="sec band" aria-labelledby="catalog">
            <div className="wrap">
              <CatalogSection copy={c.catalog} />
            </div>
          </section>
        ) : null}

        {c.facts ? (
          <section className="sec" aria-labelledby="facts">
            <div className="wrap">
              <Facts id="facts" title={c.facts.title} items={c.facts.items} />
            </div>
          </section>
        ) : null}

        {c.second ? (
          <section className="sec band" aria-labelledby="second">
            <div className="wrap">
              <Split id="second" block={c.second} />
            </div>
          </section>
        ) : null}

        <section className="sec" aria-labelledby="faq">
          <div className="wrap">
            <Faqs id="faq" title={ui.faq} faqs={c.faqs} />
          </div>
        </section>

        <section className="sec band" aria-labelledby="next">
          <div className="wrap">
            <NextSteps id="next" title={ui.nextSteps} items={nextItems} path={path} />
          </div>
        </section>
      </main>
      <Footer locale={locale} path={path} />
    </>
  );
}
