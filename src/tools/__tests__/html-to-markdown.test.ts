import { describe, expect, it } from "vitest";
import { linearGrowthBound, measureCpuGrowth } from "../../__tests__/support/cpu-growth.js";
import { decodeHtmlEntities, htmlToMarkdown } from "../html-to-markdown.js";

const md = (html: string, base = "https://example.test/dir/page.html") => htmlToMarkdown(html, base).markdown;

describe("htmlToMarkdown", () => {
  it("renders the body when the optional </head> and </p> end tags are missing", () => {
    expect(md("<html><head><title>T</title><meta charset=utf-8><body><p>first<p>second<h2>Sub</h2>")).toBe(
      "first\n\nsecond\n\n## Sub",
    );
    expect(htmlToMarkdown("<title>Page &amp; title</title><p>x</p>").title).toBe("Page & title");
  });

  it("closes implicit list items and numbers ordered lists from start", () => {
    expect(md("<ol start=3><li>a<li>b</ol><ul><li>x<li>y</ul>")).toBe("3. a\n4. b\n\n- x\n- y");
  });

  it("keeps inline emphasis, images, mailto and base-relative links", () => {
    expect(md("<p><b>bold</b> and <em>it</em> <img src='i.png' alt='pic'> <a href='mailto:a@b.test'>mail</a></p>"))
      .toBe("**bold** and _it_ ![pic](https://example.test/dir/i.png) [mail](mailto:a@b.test)");
    expect(md("<base href='https://cdn.test/root/'><a href='x (1).html'>x</a>")).toBe(
      "[x](https://cdn.test/root/x%20%281%29.html)",
    );
  });

  it("drops fragment-only, script and data links but keeps their text", () => {
    expect(md("<a href='#top'>top</a> <a href='data:text/html,x'>data</a> <a href='javascript:void(0)'>js</a>"))
      .toBe("top data js");
  });

  it("quotes blockquotes and fences code that contains backticks", () => {
    expect(md("<blockquote><p>one</p><p>two</p></blockquote>")).toBe("> one\n>\n> two");
    expect(md("<pre>use ``` here</pre>")).toBe("````\nuse ``` here\n````");
    expect(md("<p><code>a`b</code></p>")).toBe("``a`b``");
  });

  it("omits scripts, styles, comments, forms controls and navigation", () => {
    expect(md("<nav>menu</nav><!-- note --><script>if (a < b) {}</script><style>p{}</style><button>Go</button><p>body</p>"))
      .toBe("body");
  });

  it("treats a stray < as text and decodes numeric entities", () => {
    expect(md("<p>1 < 2 &#x1F600; &#169; &bogus;</p>")).toBe("1 < 2 😀 © &bogus;");
    expect(decodeHtmlEntities("&#0;&#xD800;")).toBe("��");
  });

  it("strips layout marker characters that appear in page text", () => {
    expect(md("<p>a\u0001b\u0003c</p>")).toBe("abc");
  });

  it("stays linear on tags that never close", () => {
    // Compare CPU growth across sizes to tolerate runner load; the 64x bound catches dominant superlinear costs.
    // Smaller quadratic costs can pass; tightening the bound would sacrifice noise tolerance.
    const SMALL = 37_500;
    const LARGE = 16 * SMALL;
    const MAX_GROWTH = linearGrowthBound(LARGE / SMALL);
    for (const unit of ["<a ", "<a \"", "<a '\"<b ", "<a\t"]) {
      const small = unit.repeat(Math.ceil(SMALL / unit.length));
      const html = unit.repeat(Math.ceil(LARGE / unit.length));
      expect(htmlToMarkdown(html).markdown.length).toBeGreaterThan(0);
      const { smallMs, largeMs, growth } = measureCpuGrowth(() => htmlToMarkdown(small), () => htmlToMarkdown(html), {
        fastEnoughMs: 5,
        minSampleMs: 20,
      });
      if (growth === undefined) continue;
      expect(growth, `${JSON.stringify(unit)}: ${smallMs.toFixed(1)} ms at ${SMALL}, ${largeMs.toFixed(1)} ms at ${LARGE}`).toBeLessThan(MAX_GROWTH);
    }
    // CPU-time measurement is load-independent, but collecting it takes variable wall time.
  }, 180_000);

  it("keeps parsing quoted attributes that contain > and <", () => {
    expect(htmlToMarkdown('<p><a href="https://e.com/?q=a>b" title="x<y">link</a></p>').markdown)
      .toBe('[link](https://e.com/?q=a%3Eb "x<y")');
  });

  it("reads a page nested far deeper than the tree keeps", () => {
    const depth = 100_000;
    const html = `<title>Deep</title>${"<div>".repeat(depth)}bottom${"</div>".repeat(depth)}`;
    const result = htmlToMarkdown(html);
    expect(result.title).toBe("Deep");
    expect(result.markdown).toContain("bottom");
  });

  it("reads a deeply nested list as plain text instead of re-indenting it per level, and keeps deep quotes bounded", () => {
    // Assert output rather than elapsed time; the render budget prevents deep nesting from expanding into megabytes.
    for (const [open, close] of [["<ul><li>", "</li></ul>"], ["<blockquote>", "</blockquote>"]]) {
      const levels = Math.floor(250_000 / open.length);
      const html = `<title>Nest</title>${open.repeat(levels)}deepest${close.repeat(levels)}`;
      const result = htmlToMarkdown(html);
      expect(result.title).toBe("Nest");
      expect(result.markdown).toContain("deepest");
      expect(result.markdown.length).toBeLessThan(html.length);
      if (open === "<ul><li>") expect(result.markdown).not.toMatch(/^\s*- /m);
    }
  });

  it("keeps content that sits in a table outside any row", () => {
    const markdown = htmlToMarkdown("<table><tr><td>a</td><td>b</td>row text</tr><ul><li>listed</li></ul>loose text</table>").markdown;
    expect(markdown).toContain("| a | b |");
    // Foster-parented in front of the table, as a browser places it.
    for (const text of ["row text", "- listed", "loose text"]) {
      expect(markdown).toContain(text);
      expect(markdown.indexOf(text)).toBeLessThan(markdown.indexOf("| a | b |"));
    }
  });

  describe("forms", () => {
    it("says where a page that holds only a form sends, and what it needs", () => {
      expect(md(`<html><body><form method="post" action="/book"><input type="hidden" name="token" value="a1b2"><select name="room"><option>Oak</option><option value="2" selected>Elm</option></select>
        <input name="date" placeholder="YYYY-MM-DD" required><textarea name="note">
Two &amp; "three"
lines</textarea><input type=checkbox name=tea><input type=radio name=size value=s checked><button>Book <b>now</b></button></form></body></html>`)).toBe([
        "Form: POST https://example.test/book",
        "",
        '- token (hidden) = "a1b2"',
        '- room (select): "Oak", "2" ("Elm", selected)',
        "- date (text), required, placeholder \"YYYY-MM-DD\"",
        '- note (textarea) = "Two & \\"three\\"\\nlines"',
        '- tea (checkbox) = "on"',
        '- size (radio) = "s", checked',
        '- button "Book now"',
      ].join("\n"));
    });

    it("keeps the text of a form before its fields, and fields that name the form from outside", () => {
      expect(md('<form id=f action="?q"><label>Your name <input name=who></label></form><p>after</p><input form=f name=late type=number disabled><input type=submit form=f name=go value=Send><input name=loose>')).toBe(
        'Your name\n\nForm: GET https://example.test/dir/page.html?q\n\n- who (text)\n- late (number), disabled\n- button "Send", name go\n\nafter',
      );
    });

    it("sends a form without an action to the page itself, not to the base address", () => {
      for (const action of ["", "action=''", "action=' '"]) {
        expect(md(`<base href="https://cdn.test/x/"><form ${action} enctype="multipart/form-data"><input type=file name=up></form>`)).toBe("Form: GET https://example.test/dir/page.html (multipart/form-data)\n\n- up (file)");
      }
      expect(md('<base href="https://cdn.test/x/"><form action=y><input name=a></form>')).toContain("https://cdn.test/x/y");
      expect(md('<form action="javascript:go()"><input name=a></form>')).toContain("Form: GET (no web address)");
    });

    it("never shows the value of a password", () => {
      const markdown = md('<form><input type=PASSWORD name=a value=s3cret1><input name=b autocomplete="section-x current-password" value=s3cret2><input type=hidden name="user[password]" value=s3cret3><input type=password name=c></form>');
      expect(markdown).not.toContain("s3cret");
      expect(markdown).toContain("- a (password), has a value that is not shown\n- b (text), has a value that is not shown\n- user[password] (hidden), has a value that is not shown\n- c (password)");
    });

    it("keeps each field on its line whatever its texts hold", () => {
      const markdown = md('<form><input name="x&#10;- y" value="1&#10;2&#1;0&#1;"><select name=s><option>a&#10;- b<option>c<optgroup label=g><option>d</select></form>');
      expect(markdown.split("\n").slice(2)).toEqual(['- "x\\n- y" (text) = "1\\n2\\u00010\\u0001"', '- s (select): "a - b", "c", "d"']);
    });

    it("cuts long values, choices and lists of fields, and says so", () => {
      const markdown = md(`<form><input name=v value="${"x".repeat(5000)}"><select name=s>${"<option>o</option>".repeat(120)}</select>${"<input name=f>".repeat(400)}</form>`);
      expect(markdown).toContain(`"${"x".repeat(2000)}" (cut, 5000 characters)`);
      expect(markdown).toContain(', and 70 more');
      expect(markdown).toMatch(/\n- and 202 more fields$/);
    });

    it("keeps the fields of a page too nested to render", () => {
      const open = "<ul><li>", levels = 30_000;
      expect(htmlToMarkdown(`${open.repeat(levels)}deepest<form action=/go><input name=deep></form>`, "https://example.test/").markdown).toMatch(/Form: GET https:\/\/example\.test\/go\s+- deep \(text\)/u);
    });

    it("says when a body gives no text, and not for an empty page", () => {
      for (const html of ['<body><div id="root"></div><script src=a.js></script></body>', "<nav>menu</nav>", "<script>build()</script>"]) expect(htmlToMarkdown(html), html).toMatchObject({ markdown: "", noText: true });
      for (const html of ["", "<html><head><title>T</title></head><body></body></html>", "<p>x</p>", "<form><input name=a></form>"]) expect(htmlToMarkdown(html).noText, html).toBeUndefined();
    });
  });
});
