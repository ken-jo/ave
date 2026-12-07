import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { SCHEMES } from '../../../src/ui/renderer/theme/schemes/index.js';
import { relativeLuminance } from '../../contrast-helpers.js';

// Measure the committed setting after the provider applies each shipped scheme.
async function selectScheme(page: Page, scheme: (typeof SCHEMES)[number]): Promise<void> {
  await page.evaluate(async ({ id, shell }) => {
    const api = (window as unknown as { aveApi: { updateSettings: (patch: unknown) => Promise<unknown> } }).aveApi;
    await api.updateSettings({ appearance: { mode: shell, [shell === 'dark' ? 'darkScheme' : 'lightScheme']: id } });
  }, scheme);
  await expect(page.locator('html')).toHaveAttribute('data-scheme', scheme.id);
}

function rgbToTuple(input: string): [number, number, number, number] {
  const m = input.match(
    /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?/,
  );
  if (!m) throw new Error(`unparseable color string: ${input}`);
  const r = parseFloat(m[1]!) / 255;
  const g = parseFloat(m[2]!) / 255;
  const b = parseFloat(m[3]!) / 255;
  const a = m[4] === undefined ? 1 : parseFloat(m[4]!);
  return [r, g, b, a];
}


function contrastRatio(fg: string, bg: string): number {
  const [fr, fgChannel, fb, fa] = rgbToTuple(fg);
  const [br, bgChannel, bb] = rgbToTuple(bg);
  const paintedFg: [number, number, number] = [
    fr * fa + br * (1 - fa),
    fgChannel * fa + bgChannel * (1 - fa),
    fb * fa + bb * (1 - fa),
  ];
  const fl = relativeLuminance(paintedFg);
  const bl = relativeLuminance([br, bgChannel, bb]);
  const [hi, lo] = fl > bl ? [fl, bl] : [bl, fl];
  return (hi + 0.05) / (lo + 0.05);
}

test.describe('Chat surface contrast — WCAG AA across all shipped schemes', () => {
  test('every scheme passes contrast >= 4.5:1 for body text and inline code', async ({
    mainWindow,
  }) => {
    type RowResult = {
      schemeId: string;
      bodyColor: string;
      bodyBg: string;
      bodyRatio: number;
      codeColor: string;
      codeBg: string;
      codeRatio: number;
      strongColor: string;
      strongBg: string;
      strongRatio: number;
      thColor: string;
      thBg: string;
      thRatio: number;
      tdColor: string;
      tdBg: string;
      tdRatio: number;
    };
    const failures: RowResult[] = [];
    const rows: RowResult[] = [];

    for (const scheme of SCHEMES) {
      const schemeId = scheme.id;
      await selectScheme(mainWindow, scheme);

      await mainWindow.evaluate(() => {
        const PROBE_HOST_ID = '__ave_contrast_probe__';
        document.getElementById(PROBE_HOST_ID)?.remove();
        const host = document.createElement('div');
        host.id = PROBE_HOST_ID;
        host.style.cssText = 'position:fixed;left:-9999px;top:0;width:480px;z-index:-1';

        const bubble = document.createElement('div');
        bubble.className = 'group relative max-w-[85%] rounded-md px-3 py-2 text-body-sm';

        const body = document.createElement('div');
        body.id = '__ave_contrast_probe_body__';
        body.className = 'prose prose-sm ave-prose max-w-none break-words';
        body.innerHTML =
          '<p>안녕! 오늘 <strong id="__ave_contrast_probe_strong__">날씨</strong>는 화창합니다.</p>' +
          '<p>여기는 <code id="__ave_contrast_probe_code__">inline</code> 사례입니다.</p>' +
          '<table><thead><tr>' +
          '<th id="__ave_contrast_probe_th__">날짜</th><th>날씨</th><th>최고/최저</th><th>강수</th>' +
          '</tr></thead><tbody><tr>' +
          '<td id="__ave_contrast_probe_td__">5/12(화)</td><td>구름 조금</td><td>24° / 13°</td><td>1%</td>' +
          '</tr></tbody></table>';

        bubble.appendChild(body);
        host.appendChild(bubble);
        // Assistant text renders inside the conversation tile. On macOS the window ground (body) is clear over the window
        // material (html[data-glass], e7fbaf70d) while the tile stays opaque, so the probe measures against the tile.
        const tile = document.querySelector('[data-testid="pane"]');
        if (!tile) throw new Error('conversation tile missing');
        tile.appendChild(host);
      });

      const probe = await mainWindow.evaluate(() => {
        const body = document.getElementById('__ave_contrast_probe_body__');
        const code = document.getElementById('__ave_contrast_probe_code__');
        const strong = document.getElementById('__ave_contrast_probe_strong__');
        const th = document.getElementById('__ave_contrast_probe_th__');
        const td = document.getElementById('__ave_contrast_probe_td__');
        if (!body || !code || !strong || !th || !td) throw new Error('probe missing after injection');
        const bodyP = body.querySelector('p');
        if (!bodyP) throw new Error('probe paragraph missing');

        function paintedBg(el: Element): string {
          let cur: Element | null = el;
          while (cur) {
            const style = getComputedStyle(cur);
            const bg = style.backgroundColor;
            if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return bg;
            cur = cur.parentElement;
          }
          return getComputedStyle(document.documentElement).backgroundColor || 'rgb(255, 255, 255)';
        }

        const bodyColor = getComputedStyle(bodyP).color;
        const bodyBg = paintedBg(bodyP);
        const codeStyle = getComputedStyle(code);
        const codeColor = codeStyle.color;
        const codeBg =
          codeStyle.backgroundColor && codeStyle.backgroundColor !== 'rgba(0, 0, 0, 0)'
            ? codeStyle.backgroundColor
            : paintedBg(code);
        const strongColor = getComputedStyle(strong).color;
        const strongBg = paintedBg(strong);
        const thColor = getComputedStyle(th).color;
        const thBg = paintedBg(th);
        const tdColor = getComputedStyle(td).color;
        const tdBg = paintedBg(td);
        return { bodyColor, bodyBg, codeColor, codeBg, strongColor, strongBg, thColor, thBg, tdColor, tdBg };
      });

      const bodyRatio = contrastRatio(probe.bodyColor, probe.bodyBg);
      const codeRatio = contrastRatio(probe.codeColor, probe.codeBg);
      const strongRatio = contrastRatio(probe.strongColor, probe.strongBg);
      const thRatio = contrastRatio(probe.thColor, probe.thBg);
      const tdRatio = contrastRatio(probe.tdColor, probe.tdBg);

      const row: RowResult = {
        schemeId,
        bodyColor: probe.bodyColor,
        bodyBg: probe.bodyBg,
        bodyRatio,
        codeColor: probe.codeColor,
        codeBg: probe.codeBg,
        codeRatio,
        strongColor: probe.strongColor,
        strongBg: probe.strongBg,
        strongRatio,
        thColor: probe.thColor,
        thBg: probe.thBg,
        thRatio,
        tdColor: probe.tdColor,
        tdBg: probe.tdBg,
        tdRatio,
      };
      rows.push(row);
      // Body text requires 4.5 contrast; translucent table cells allow a 4.0 floor.
      if (bodyRatio < 4.5 || codeRatio < 4.5 || strongRatio < 4.5 || thRatio < 4.5 || tdRatio < 4.0) {
        failures.push(row);
      }
    }

    await mainWindow.evaluate(() => {
      document.getElementById('__ave_contrast_probe__')?.remove();
    });

    if (failures.length > 0) {
      const lines = failures.map(
        (f) =>
          `  schemeId=${f.schemeId}: ` +
          `body=${f.bodyRatio.toFixed(2)} ` +
          `code=${f.codeRatio.toFixed(2)} ` +
          `strong=${f.strongRatio.toFixed(2)} (color=${f.strongColor} bg=${f.strongBg}) ` +
          `th=${f.thRatio.toFixed(2)} (color=${f.thColor}) ` +
          `td=${f.tdRatio.toFixed(2)} (color=${f.tdColor})`,
      );
      throw new Error(
        `Contrast regression — ${failures.length}/${rows.length} schemes below threshold:\n${lines.join('\n')}`,
      );
    }

    expect(failures, 'all schemes must clear WCAG AA body-text contrast').toHaveLength(0);
    expect(rows).toHaveLength(SCHEMES.length);
  });

  test('user bubble and composer semantic classes resolve and keep text contrast >= 4.5:1', async ({
    mainWindow,
  }) => {
    const REQUIRED_SEMANTIC_TOKENS = [
      '--message-user-bg',
      '--message-user-fg',
      '--message-user-border',
      '--message-user-muted',
      '--message-user-action',
      '--input-bar-bg',
      '--input-bar-fg',
      '--input-bar-placeholder',
      '--input-bar-border',
      '--input-bar-focus',
      '--input-bar-subtle',
      '--input-bar-action',
    ] as const;

    type SemanticRow = {
      schemeId: string;
      missingTokens: string[];
      userColor: string;
      userBg: string;
      userRatio: number;
      composerColor: string;
      composerBg: string;
      composerRatio: number;
      placeholderColor: string;
      placeholderBg: string;
      placeholderRatio: number;
    };

    const rows: SemanticRow[] = [];
    const failures: SemanticRow[] = [];

    for (const scheme of SCHEMES) {
      const schemeId = scheme.id;
      await selectScheme(mainWindow, scheme);

      // Use production class chains so missing compiled utilities cannot pass token-only checks.
      await mainWindow.evaluate(() => {
        const PROBE_HOST_ID = '__ave_semantic_contrast_probe__';
        document.getElementById(PROBE_HOST_ID)?.remove();

        const host = document.createElement('div');
        host.id = PROBE_HOST_ID;
        host.style.cssText = 'position:fixed;left:-9999px;top:0;width:480px;z-index:-1';

        const userBubble = document.createElement('div');
        userBubble.id = '__ave_semantic_user_bubble__';
        userBubble.className =
          'rounded-lg bg-message-user px-3.5 py-2.5 text-body-sm text-message-user-foreground shadow-(--depth-plane)';
        userBubble.textContent = '사용자 질문 대비 검증';

        const composerSurface = document.createElement('div');
        composerSurface.id = '__ave_semantic_composer_surface__';
        composerSurface.className =
          'rounded-xl border border-transparent bg-sink text-input-bar-foreground shadow-(--depth-sink)';

        const composerInput = document.createElement('textarea');
        composerInput.id = '__ave_semantic_composer_input__';
        composerInput.className =
          'bg-transparent text-body-sm text-input-bar-foreground placeholder:text-body-sm placeholder:text-input-bar-placeholder';
        composerInput.value = '입력된 대화 대비 검증';
        composerInput.placeholder = '메시지를 입력하세요';
        composerSurface.appendChild(composerInput);

        host.append(userBubble, composerSurface);
        document.body.appendChild(host);
      });

      const probe = await mainWindow.evaluate(
        ({ tokenNames }: { tokenNames: string[] }) => {
          const userBubble = document.getElementById('__ave_semantic_user_bubble__');
          const composerSurface = document.getElementById('__ave_semantic_composer_surface__');
          const composerInput = document.getElementById('__ave_semantic_composer_input__');
          if (!userBubble || !composerSurface || !composerInput) {
            throw new Error('semantic contrast probe missing after injection');
          }

          function paintedBg(el: Element): string {
            let cur: Element | null = el;
            while (cur) {
              const bg = getComputedStyle(cur).backgroundColor;
              if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return bg;
              cur = cur.parentElement;
            }
            return getComputedStyle(document.documentElement).backgroundColor || 'rgb(255, 255, 255)';
          }

          const rootStyle = getComputedStyle(document.documentElement);
          const tokenValues = Object.fromEntries(
            tokenNames.map((name) => [name, rootStyle.getPropertyValue(name).trim()]),
          );
          const userStyle = getComputedStyle(userBubble);
          const composerStyle = getComputedStyle(composerInput);
          const placeholderStyle = getComputedStyle(composerInput, '::placeholder');

          return {
            tokenValues,
            userColor: userStyle.color,
            userBg: paintedBg(userBubble),
            composerColor: composerStyle.color,
            composerBg: paintedBg(composerInput),
            placeholderColor: placeholderStyle.color,
            placeholderBg: paintedBg(composerInput),
          };
        },
        { tokenNames: [...REQUIRED_SEMANTIC_TOKENS] },
      );

      const row: SemanticRow = {
        schemeId,
        missingTokens: REQUIRED_SEMANTIC_TOKENS.filter((name) => !probe.tokenValues[name]),
        userColor: probe.userColor,
        userBg: probe.userBg,
        userRatio: contrastRatio(probe.userColor, probe.userBg),
        composerColor: probe.composerColor,
        composerBg: probe.composerBg,
        composerRatio: contrastRatio(probe.composerColor, probe.composerBg),
        placeholderColor: probe.placeholderColor,
        placeholderBg: probe.placeholderBg,
        placeholderRatio: contrastRatio(probe.placeholderColor, probe.placeholderBg),
      };
      rows.push(row);

      if (
        row.missingTokens.length > 0 ||
        row.userRatio < 4.5 ||
        row.composerRatio < 4.5 ||
        row.placeholderRatio < 4.5
      ) {
        failures.push(row);
      }
    }

    await mainWindow.evaluate(() => {
      document.getElementById('__ave_semantic_contrast_probe__')?.remove();
    });

    if (failures.length > 0) {
      const lines = failures.map(
        (failure) =>
          `  schemeId=${failure.schemeId}: ` +
          `missing=[${failure.missingTokens.join(', ')}] ` +
          `user=${failure.userRatio.toFixed(2)} (color=${failure.userColor} bg=${failure.userBg}) ` +
          `composer=${failure.composerRatio.toFixed(2)} (color=${failure.composerColor} bg=${failure.composerBg}) ` +
          `placeholder=${failure.placeholderRatio.toFixed(2)} ` +
          `(color=${failure.placeholderColor} bg=${failure.placeholderBg})`,
      );
      throw new Error(
        `Semantic chat contrast regression — ${failures.length}/${rows.length} schemes failed:\n${lines.join('\n')}`,
      );
    }

    expect(failures, 'semantic chat text must clear WCAG AA and all required tokens must resolve').toHaveLength(0);
    expect(rows).toHaveLength(SCHEMES.length);
  });
});
