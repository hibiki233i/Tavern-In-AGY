import { describe, expect, it } from 'vitest';
import { extractTavernHelperScripts } from '../src/core/card-parser.js';
import { foldUnknownCustomTags, splitFloorSegments } from '../src/core/regex-engine.js';
import { buildSandboxedSrcDoc, isProseBeautifierScript } from '../src/ui/sandbox-shim.js';

describe('Frontend & beautifier rendering compatibility fixes', () => {
  it('recursively extracts nested 4.x folder scripts while inheriting parent disabled state and collecting origins', () => {
    const origins = new Set<string>();
    const rawHelper = [
      [
        'scripts',
        [
          {
            type: 'folder',
            value: {
              name: 'HUD Suite',
              enabled: true,
              scripts: [
                {
                  type: 'script',
                  value: {
                    name: 'Status Bar',
                    content: "const bg = 'https://cdn.example.com/bg.png';",
                    enabled: true,
                  },
                },
                {
                  type: 'folder',
                  name: 'Disabled Backup',
                  enabled: false,
                  scripts: [
                    {
                      name: 'Old Script',
                      content: 'console.log(1);',
                      enabled: true,
                    },
                  ],
                },
              ],
            },
          },
          {
            name: 'Flat Script',
            content: 'console.log(2);',
            enabled: true,
          },
        ],
      ],
    ];

    const scripts = extractTavernHelperScripts(rawHelper, origins);
    expect(scripts).toHaveLength(3);
    expect(scripts[0]).toMatchObject({ name: 'Status Bar', enabled: true });
    expect(scripts[1]).toMatchObject({ name: 'Old Script', enabled: false });
    expect(scripts[2]).toMatchObject({ name: 'Flat Script', enabled: true });
    expect(origins.has('https://cdn.example.com')).toBe(true);
  });

  it('parses bare ``` HTML fences cleanly without leaking leading backticks and leaves non-HTML code blocks untouched', () => {
    const input = [
      '夜色渐深。',
      '```',
      '<!DOCTYPE html><html><head><style>body{color:#fff}</style></head><body><div>Status</div></body></html>',
      '```',
      '```js',
      'const x = 1;',
      '```',
      '```',
      'just plain fenced text',
      '```',
    ].join('\n');

    const segs = splitFloorSegments(input);
    expect(segs.some((s) => s.kind === 'widget' && s.html.includes('<div>Status</div>'))).toBe(true);
    const textJoined = segs
      .filter((s) => s.kind === 'text')
      .map((s) => s.content)
      .join('\n');
    expect(textJoined).not.toContain('<!DOCTYPE html>');
    expect(textJoined).toContain('夜色渐深。');
    expect(textJoined).toContain('const x = 1;');
    expect(textJoined).toContain('just plain fenced text');
  });

  it('handles 4-backtick fences and inner ``` lines inside full HTML documents without truncating HTML', () => {
    const fourTickInput = [
      '正文开始。',
      '````',
      '<!DOCTYPE html><html><body><script>const md = `\n```\ncode\n```\n`;</script><div>Tail OK</div></body></html>',
      '````',
      '正文结束。',
    ].join('\n');

    const segs4 = splitFloorSegments(fourTickInput);
    const widget4 = segs4.find((s) => s.kind === 'widget');
    expect(widget4).toBeDefined();
    expect(widget4?.kind === 'widget' && widget4.html).toContain('<div>Tail OK</div>');
    expect(segs4.some((s) => s.kind === 'text' && s.content.includes('正文结束。'))).toBe(true);

    const threeTickWithInnerFence = [
      '```',
      '<!DOCTYPE html><html><body><pre>',
      '```',
      '</pre><div>Still Inside HTML</div></body></html>',
      '```',
    ].join('\n');
    const segs3 = splitFloorSegments(threeTickWithInnerFence);
    const widget3 = segs3.find((s) => s.kind === 'widget');
    expect(widget3).toBeDefined();
    expect(widget3?.kind === 'widget' && widget3.html).toContain('Still Inside HTML');
  });

  it('unwraps non-CoT custom tags enclosing only a full HTML doc while still escaping raw scripts in unknown tags and CoT', () => {
    const wrappedHud =
      '剧情继续。\n<status_hud>\n<!DOCTYPE html><html><body><style>.a{color:red}</style><div class="a">HP 100</div></body></html>\n</status_hud>';
    const afterFold = foldUnknownCustomTags(wrappedHud, 'fold');
    const segs = splitFloorSegments(afterFold);
    expect(segs.some((s) => s.kind === 'widget' && s.html.includes('HP 100'))).toBe(true);

    // Security invariant: raw <script> mixed in unknown tag MUST remain escaped inside <details>
    const evil = foldUnknownCustomTags('<custom_note>hi <script>alert(1)</script></custom_note>', 'fold');
    expect(evil).not.toContain('<script>');
    expect(evil).toContain('&lt;script&gt;');

    // CoT tag enclosing HTML MUST stay folded, not unwrapped into visible prose
    const cotWithDoc = foldUnknownCustomTags(
      '<thinking><!DOCTYPE html><html><body>draft</body></html></thinking>',
      'fold',
    );
    expect(cotWithDoc).toContain('<details>');
    expect(cotWithDoc).toContain('&lt;!DOCTYPE html&gt;');
  });

  it('recognizes jQuery and style-injection prose beautifiers while excluding MVU schema scripts', () => {
    const jqBeautifier = `$('.mes_text').each(function(){ $(this).addClass('styled'); });`;
    const styleBeautifier = `const css = '<style>#chat .mes_text { font-family: serif; }</style>'; document.head.insertAdjacentHTML('beforeend', css);`;
    const mvuSchema = `registerVariableSchema(z.object({ hp: z.number() })); // .mes_text`;

    expect(isProseBeautifierScript(jqBeautifier)).toBe(true);
    expect(isProseBeautifierScript(styleBeautifier)).toBe(true);
    expect(isProseBeautifierScript(mvuSchema)).toBe(false);
  });

  it('executes formatAsTavernRegexedString with active regex scripts and gives fixed/100vh frontends a constant non-looping height', async () => {
    const vm = await import('node:vm');
    const doc = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-beautify-compat',
      charName: 'Shizi',
      userName: 'Master',
      statData: { hp: 90 },
      regexScripts: [
        {
          findRegex: '/<status>(.*?)<\\/status>/gs',
          replaceString: '<div class="hud">$1 ({{char}})</div>',
          placement: [2],
          markdownOnly: true,
        },
      ],
    });
    const firstOpen = doc.indexOf('<script>');
    const firstClose = doc.indexOf('</script>');
    const shimJs = doc.slice(firstOpen + '<script>'.length, firstClose);

    const posted: Array<Record<string, unknown>> = [];
    const loadListeners: Array<() => void> = [];
    const fixedChild = {
      tagName: 'DIV',
      getAttribute: () => 'height: 100vh;',
      getBoundingClientRect: () => ({ width: 400, height: 600, bottom: 600 }),
    };
    const fakeWindow: Record<string, unknown> = {
      parent: { postMessage: (msg: Record<string, unknown>) => posted.push(msg) },
      addEventListener: (type: string, fn: () => void) => {
        if (type === 'load') loadListeners.push(fn);
      },
      innerHeight: 600,
      scrollY: 0,
      getComputedStyle: (el: unknown) =>
        el === fixedChild
          ? { position: 'fixed', paddingBottom: '0', marginBottom: '0', display: 'block' }
          : { position: 'static', paddingBottom: '0', marginBottom: '0', display: 'block' },
    };
    const sandbox = vm.createContext({
      window: fakeWindow,
      document: {
        readyState: 'complete',
        body: { children: [fixedChild], offsetHeight: 0, querySelector: () => null },
        addEventListener: () => {},
        dispatchEvent: () => {},
        querySelectorAll: () => [],
      },
      console,
      setTimeout: (fn: () => void) => {
        fn();
        return 1;
      },
      clearTimeout,
      Promise, Map, Set, Symbol, JSON, Object, Array, Number, String, Boolean, Math, Date, RegExp,
      Element: class {}, NodeList: class {}, HTMLCollection: class {}, Event: class { constructor(public type: string) {} },
    });
    vm.runInContext(shimJs, sandbox);

    const TH = fakeWindow.TavernHelper as Record<string, any>;
    const rp = fakeWindow.regex_placement as Record<string, number>;
    expect(rp.USER_INPUT).toBe(1);
    expect(rp.AI_OUTPUT).toBe(2);
    expect(TH.formatAsTavernRegexedString('<status>OK</status>', rp.AI_OUTPUT)).toBe('<div class="hud">OK (Shizi)</div>');
    expect(TH.formatAsTavernRegexedString('<status>OK</status>', 'ai_output', 'display')).toBe('<div class="hud">OK (Shizi)</div>');
    // String & numeric non-matching placements should leave text untouched
    expect(TH.formatAsTavernRegexedString('<status>OK</status>', rp.USER_INPUT)).toBe('<status>OK</status>');
    expect(TH.formatAsTavernRegexedString('<status>OK</status>', 'user_input')).toBe('<status>OK</status>');
    // Prompt view should skip markdownOnly display regex
    expect(TH.formatAsTavernRegexedString('<status>OK</status>', 'ai_output', 'prompt')).toBe('<status>OK</status>');

    // Trigger height measurement for fixed/100vh-only frontend -> constant 520px (no collapse, no feedback loop)
    for (const fn of loadListeners) fn();
    const resizeMsg = posted.find((m) => m.type === 'tavern:resize');
    expect(resizeMsg?.height).toBe(520);
  });

  it('splits trailing narrative prose out of bare styled widgets and decodes HTML entities in widget titles', () => {
    const bigCss = `.demo-card{color:#e2e8f0;${'border-color:#00a8ff;'.repeat(140)}}`;
    const input = [
      '前文段落一。',
      '',
      `<style>${bigCss}</style><div class="demo-card"><details class="demo-sec"><summary>&gt;&gt; 详情展开</summary><div class="demo-line">30 &gt;= 28</div></details><div class="demo-foot">CARD FOOTER</div></div>`,
      '',
      '卡片之后的后置正文段落。',
      '',
      '第二段后置正文也应保留在阅读器中。',
    ].join('\n');

    const segs = splitFloorSegments(input);
    expect(segs).toHaveLength(3);
    expect(segs[0]).toEqual({ kind: 'text', content: '前文段落一。' });
    expect(segs[1].kind).toBe('widget');
    if (segs[1].kind === 'widget') {
      expect(segs[1].title).toBe('>> 详情展开');
      expect(segs[1].html).toContain('CARD FOOTER');
      expect(segs[1].html).not.toContain('卡片之后的后置正文段落');
    }
    expect(segs[2]).toEqual({
      kind: 'text',
      content: '卡片之后的后置正文段落。\n\n第二段后置正文也应保留在阅读器中。',
    });
  });

  it('keeps interleaved bare styled widgets and prose properly separated', () => {
    const bigCss = `.box{color:#fff;${'padding:4px;'.repeat(230)}}`;
    const widget = `<style>${bigCss}</style><div class="box">CARD</div>`;
    const input = ['开头正文。', widget, '中间正文。', widget, '结尾正文。'].join('\n\n');
    const segs = splitFloorSegments(input);
    expect(segs.map((s) => s.kind)).toEqual(['text', 'widget', 'text', 'widget', 'text']);
    expect(segs[0].kind === 'text' && segs[0].content).toBe('开头正文。');
    expect(segs[2].kind === 'text' && segs[2].content).toBe('中间正文。');
    expect(segs[4].kind === 'text' && segs[4].content).toBe('结尾正文。');
  });

  it.each(['p', 'pre', 'textarea', 'figure', 'span'])('keeps blank lines inside a styled %s intact', tag => {
    const widget = '<style>' + '.box{color:red}'.repeat(180) + '</style><div>Title</div>' +
      '<' + tag + '>first\n\n    second</' + tag + '>';
    expect(splitFloorSegments(widget + '\n\nafter')).toEqual([
      { kind: 'widget', html: widget }, { kind: 'text', content: 'after' },
    ]);
  });

  it('slices styled widgets at CRLF whitespace without rewriting scripts, comments or CSS', () => {
    const widget = [
      '<style>.x::after { content: "<div>"; }\n\n   .y { color:red }</style>',
      '<div title="a > b">box</div><!-- <section> -->',
      '<script>const text = `<div>\n\n    keep indent`;</script>',
    ].join('\r\n');
    expect(splitFloorSegments(widget + '\r\n \t\r\n正文')).toEqual([
      { kind: 'widget', html: widget }, { kind: 'text', content: '正文' },
    ]);
  });

  it('keeps a script with its DOM when top-level text precedes it', () => {
    const widget = '<style>.box{color:red}</style><div>box</div>\n\ncaption\n\n<script>init()</script>';
    expect(splitFloorSegments(widget + '\n\nafter')).toEqual([
      { kind: 'widget', html: widget }, { kind: 'text', content: 'after' },
    ]);
    const interactive = '<div onclick="toggle()">box</div>\n\ncaption';
    expect(splitFloorSegments(interactive)).toEqual([{ kind: 'widget', html: interactive }]);
  });

  it('does not split blank lines inside an open HTML container or inside a full HTML document', () => {
    const bigCss = `.card{color:#fff;${'margin:2px;'.repeat(240)}}`;
    const openDivWithBlank = [
      `<style>${bigCss}</style><div class="card">`,
      '',
      '容器内的文字',
      '',
      '</div>',
      '',
      '容器外的新段落。',
    ].join('\n');
    const segs = splitFloorSegments(openDivWithBlank);
    expect(segs).toHaveLength(2);
    expect(segs[0].kind).toBe('widget');
    if (segs[0].kind === 'widget') {
      expect(segs[0].html).toContain('容器内的文字');
      expect(segs[0].html).not.toContain('容器外的新段落。');
    }
    expect(segs[1]).toEqual({ kind: 'text', content: '容器外的新段落。' });

    const fullDoc = [
      '<!DOCTYPE html><html><head><title>A &amp; B</title></head><body>',
      '',
      '文档内部段落',
      '',
      '</body></html>',
    ].join('\n');
    const docSegs = splitFloorSegments(fullDoc);
    expect(docSegs).toHaveLength(1);
    expect(docSegs[0].kind).toBe('widget');
    if (docSegs[0].kind === 'widget') {
      expect(docSegs[0].title).toBe('A & B');
      expect(docSegs[0].html).toContain('文档内部段落');
    }
  });
});

it('preserves multiline inline elements and standalone scoped styles with their markup', () => {
  const span = '<span style="color:red">\n甲\n乙</span>';
  expect(splitFloorSegments('开头\n' + span + '\n结尾')).toEqual([
    { kind: 'text', content: '开头' }, { kind: 'html', html: span }, { kind: 'text', content: '结尾' },
  ]);
  const styled = '<style>.a{color:red}</style>\n\n<div class="a"><pre>first\n\n    second</pre></div>';
  expect(splitFloorSegments(styled + '\n\n结尾')).toEqual([
    { kind: 'html', html: styled }, { kind: 'text', content: '结尾' },
  ]);
});

it('keeps a standalone button with the script that binds it', () => {
  const html = '<button>前进</button><script>go()</script>';
  expect(splitFloorSegments('地点 旧街\n\n' + html)).toEqual([
    { kind: 'text', content: '地点 旧街' }, { kind: 'widget', html },
  ]);
});
