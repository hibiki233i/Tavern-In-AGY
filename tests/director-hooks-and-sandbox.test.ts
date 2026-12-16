import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TavernStorage } from '../src/core/storage.js';
import { handleSessionStart } from '../src/agy/hook-session-start.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';
import { buildHelperScriptsStageHtml, buildSandboxedSrcDoc, safeJsonForInlineScript } from '../src/ui/sandbox-shim.js';
import { MvuZodRuntimeHost } from '../src/ui/MvuZodRuntimeHost.js';
import { TavernFrontendHost } from '../src/ui/TavernFrontendHost.js';

describe('card helper runtime and template preview', () => {
  it('offers the shared helper controls independently of template availability', () => {
    const frontend = {
      cardId: 'sample', cardName: 'Sample', customExtensions: {},
      helperScripts: [{ id: 'sample-widget', name: 'Widget', enabled: true, content: 'window.sampleWidgetLoaded = true;' }],
      htmlTemplates: [{ name: 'Status', findRegex: '', html: '<section>Sample preview</section>' }],
    };
    const commonProps = { frontend, statData: {}, storyTurns: [], userName: '', onUpdateStatData: () => {} };
    const runtime = renderToStaticMarkup(createElement(MvuZodRuntimeHost, commonProps));
    expect(runtime.match(/<iframe\b/g)).toHaveLength(1);
    expect(runtime).toContain('window.sampleWidgetLoaded = true;');

    const renderSettings = (helperRuntimeReady: boolean, htmlTemplates = frontend.htmlTemplates) =>
      renderToStaticMarkup(createElement(TavernFrontendHost, {
        ...commonProps, frontend: { ...frontend, htmlTemplates }, helperRuntimeReady,
        onRestartHelperRuntime: () => {}, onSendSlashOrMessage: () => {},
      }));

    const settings = renderSettings(false);
    expect(settings).toContain('打开预览');
    expect(settings).toContain('初始化中');
    expect(settings).not.toContain('<iframe');
    const scriptsOnly = renderSettings(true, []);
    expect(scriptsOnly).toContain('运行中');
    expect(scriptsOnly).toContain('重启后台脚本');
    expect(scriptsOnly).not.toContain('打开预览');
    expect(scriptsOnly).not.toContain('<iframe');
  });
});

describe('Director Mode multi-agent hook lifecycle', () => {
  it('isolates story-writer from director prompts and prevents duplicate dispatch on reactive wakeup', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-director-hooks-'));
    try {
      const storage = new TavernStorage(tmpDir);
      storage.saveCard({
        id: 'card-1',
        name: 'Shizi',
        description: 'A devoted butler maid.',
        personality: 'Warm and sharp.',
        scenario: 'Study room',
        firstMessage: 'Welcome back.',
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      storage.saveConfig({
        enabled: true,
        directorMode: true,
        activeCardId: 'card-1',
      });

      // 0. Normal AGY coding window (never ran `/rp`) MUST stay 100% untouched even when config.enabled=true
      const normalPre = handlePreInvocation(
        { conversationId: 'coding-conv', lastUserInput: '帮我修一下这个 TypeScript 类型报错', invocationNum: 1 },
        storage,
      );
      expect(normalPre.injectSteps).toBeUndefined();
      expect(storage.getSession('default').pendingDirectorInput).toBeUndefined();

      // 1. Director main window opens -> SessionStart must stay 100% clean ({})
      const dirStart = handleSessionStart({ conversationId: 'director-conv' }, storage);
      expect(dirStart.injectSteps).toBeUndefined();

      // 1b. User invokes `/rp` in director-conv -> binds THIS window only, does NOT dispatch writer
      const rpActivate = handlePreInvocation(
        { conversationId: 'director-conv', lastUserInput: '/rp', invocationNum: 1 },
        storage,
      );
      expect(rpActivate.injectSteps).toBeUndefined();
      expect(storage.getSession('director-conv').rpModeActive).toBe(true);
      expect(storage.getSession('coding-conv').rpModeActive).toBeUndefined();

      // 1c. OOC panel-open request inside bound RP window -> instructs opening panel directly, no writer dispatch
      const oocOpen = handlePreInvocation(
        { conversationId: 'director-conv', lastUserInput: '打开侧边栏面板', invocationNum: 1 },
        storage,
      );
      expect(oocOpen.injectSteps?.length).toBe(1);
      expect(oocOpen.injectSteps?.[0].systemMessage.systemMessage).toContain('story_open_panel');
      expect(storage.getSession('default').pendingDirectorInput).toBeUndefined();

      // 2. User sends "继续" -> Director PreInvocation dispatches plugin `story-writer` by default
      const dirPre1 = handlePreInvocation(
        { conversationId: 'director-conv', lastUserInput: '继续', invocationNum: 1 },
        storage,
      );
      expect(dirPre1.injectSteps?.length).toBe(1);
      expect(dirPre1.injectSteps?.[0].systemMessage.systemMessage).toContain('[Story Director · Turn Router]');
      expect(dirPre1.injectSteps?.[0].systemMessage.systemMessage).toContain('TypeName="story-writer"');
      expect(storage.getSession('default').directorTurnState).toBe('dispatched');
      expect(storage.getSession('default').pendingDirectorInput).toBe('继续');

      // 3. writer subagent spawns -> SessionStart consumes pendingDirectorInput, injects [Current Turn User Input] + writer protocol, and marks isWriterSubagent
      const writerStart = handleSessionStart({ conversationId: 'writer-conv-1' }, storage);
      expect((writerStart.injectSteps?.length ?? 0)).toBeGreaterThan(0);
      const writerInjectedText = (writerStart.injectSteps ?? [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(writerInjectedText).toContain('[Current Turn User Input]');
      expect(writerInjectedText).toContain('[Story Panel Delivery]');
      expect(writerInjectedText).toContain('当前处于纯净互动小说创作模式');
      expect(writerInjectedText).toContain('继续');
      expect(storage.getSession('writer-conv-1').isWriterSubagent).toBe(true);
      expect(storage.getSession('default').pendingDirectorInput).toBeUndefined();

      // 4. [BUG 1] story-writer triggers PreInvocation -> MUST return {} and NOT inject [Story Director · Turn Router] or overwrite shared state
      const writerPre = handlePreInvocation(
        { conversationId: 'writer-conv-1', lastUserInput: 'Write turn #1 for 继续', invocationNum: 1 },
        storage,
      );
      expect(writerPre.injectSteps).toBeUndefined();
      expect(storage.getSession('default').pendingDirectorInput).toBeUndefined();
      expect(storage.getSession('default').lastUserInputForCommit).toBe('继续');

      // 5. story-writer commits turn via story_commit_turn -> sets directorTurnState = 'committed'
      const sharedAfterCommit = storage.getSession('default');
      sharedAfterCommit.directorTurnState = 'committed';
      sharedAfterCommit.lastUserInputForCommit = undefined;
      storage.saveSession(sharedAfterCommit);

      // 6. [BUG 2] AGY reactively wakes up director with invocationNum: 1 and same lastUserInput -> MUST return {} (no duplicate dispatch)
      const dirWakeup = handlePreInvocation(
        { conversationId: 'director-conv', lastUserInput: '继续', invocationNum: 1 },
        storage,
      );
      expect(dirWakeup.injectSteps).toBeUndefined();
      expect(storage.getSession('default').directorTurnState).toBe('idle');

      // 7. Next turn: side-pane stages real user text locally and sends only a minimal floor trigger to main chat
      const stagedNow = Date.now();
      const stagedSession = storage.getSession('default');
      stagedSession.stagedSidePaneInput = '她推开殿门，轻声唤道：“主人，该起榻了。”';
      stagedSession.stagedSidePaneInputAt = stagedNow;
      stagedSession.pendingDirectorInput = stagedSession.stagedSidePaneInput;
      stagedSession.pendingDirectorInputAt = stagedNow;
      stagedSession.lastUserInputForCommit = stagedSession.stagedSidePaneInput;
      storage.saveSession(stagedSession);

      const dirNextTurn = handlePreInvocation(
        { conversationId: 'director-conv', lastUserInput: '第 #2 楼 · 开始演绎', invocationNum: 1 },
        storage,
      );
      expect(dirNextTurn.injectSteps?.length).toBe(1);
      expect(dirNextTurn.injectSteps?.[0].systemMessage.systemMessage).toContain('[Story Director · Turn Router]');
      expect(storage.getSession('default').pendingDirectorInput).toBe('她推开殿门，轻声唤道：“主人，该起榻了。”');
      expect(storage.getSession('default').lastUserInputForCommit).toBe('她推开殿门，轻声唤道：“主人，该起榻了。”');
      // Direct channel: PreInvocation must NOT delete stagedSidePaneInput; SessionStart is the sole consumer
      expect(storage.getSession('default').stagedSidePaneInput).toBe('她推开殿门，轻声唤道：“主人，该起榻了。”');

      // 7b. [REGRESSION] AGY fires a 2nd PreInvocation right after invoke_subagent returns (BEFORE writer SessionStart runs!)
      // without invocationNum > 1 -> MUST return {} (no duplicate router prompt) AND MUST NOT overwrite real staged input!
      const dirMidTurnEcho = handlePreInvocation(
        { conversationId: 'director-conv', lastUserInput: '第 #2 楼 · 开始演绎' },
        storage,
      );
      expect(dirMidTurnEcho.injectSteps).toBeUndefined();
      expect(storage.getSession('default').pendingDirectorInput).toBe('她推开殿门，轻声唤道：“主人，该起榻了。”');
      expect(storage.getSession('default').lastUserInputForCommit).toBe('她推开殿门，轻声唤道：“主人，该起榻了。”');

      // 8. Writer SessionStart consumes stagedSidePaneInput/pendingDirectorInput and receives the REAL user input
      const writerStart2 = handleSessionStart({ conversationId: 'writer-conv-2' }, storage);
      const writer2Text = (writerStart2.injectSteps ?? []).map((s) => s.systemMessage.systemMessage).join('\n');
      expect(writer2Text).toContain('她推开殿门，轻声唤道：“主人，该起榻了。”');
      expect(writer2Text).not.toContain('第 #2 楼 · 开始演绎');
      expect(storage.getSession('default').pendingDirectorInput).toBeUndefined();
      expect(storage.getSession('default').stagedSidePaneInput).toBeUndefined();
      const dirWakeupBeforeCommit = handlePreInvocation(
        { conversationId: 'director-conv', lastUserInput: '第 #2 楼 · 开始演绎', invocationNum: 1 },
        storage,
      );
      expect(dirWakeupBeforeCommit.injectSteps).toBeUndefined();
      // SessionStart claiming the handoff is not evidence of failure or completion.
      expect(storage.getSession('default').directorTurnState).toBe('dispatched');

      // 8b. [REGRESSION] Full transcript-backed 4-call director turn (Call 1 dispatch, Call 2 post-invoke, Call 3 wakeup, Call 4 post-kill)
      const transcriptPath = path.join(tmpDir, 'director-transcript.jsonl');
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ step_index: 7, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-27T08:30:57Z' })}\n`,
        'utf8',
      );
      const stagedNow3 = Date.now() + 5;
      const s3 = storage.getSession('default');
      s3.stagedSidePaneInput = '转身按住她的手腕，低声问她为何深夜来访。';
      s3.stagedSidePaneInputAt = stagedNow3;
      s3.pendingDirectorInput = s3.stagedSidePaneInput;
      s3.pendingDirectorInputAt = stagedNow3;
      s3.lastUserInputForCommit = s3.stagedSidePaneInput;
      storage.saveSession(s3);

      const call1 = handlePreInvocation({ conversationId: 'director-conv', lastUserInput: '第 #3 楼 · 开始演绎', transcriptPath }, storage);
      expect(call1.injectSteps?.length).toBe(1);
      // Call 2: right after invoke_subagent returns (before SessionStart)
      const call2 = handlePreInvocation({ conversationId: 'director-conv', lastUserInput: '第 #3 楼 · 开始演绎', transcriptPath }, storage);
      expect(call2.injectSteps).toBeUndefined();
      // Writer SessionStart + commit
      const writerStart3 = handleSessionStart({ conversationId: 'writer-conv-3' }, storage);
      expect((writerStart3.injectSteps ?? []).map((x) => x.systemMessage.systemMessage).join('\n')).toContain('转身按住她的手腕');
      const s3Committed = storage.getSession('default');
      s3Committed.directorTurnState = 'committed';
      s3Committed.directorCommittedAt = Date.now();
      s3Committed.lastUserInputForCommit = undefined;
      storage.saveSession(s3Committed);
      // Call 3: reactive wakeup after writer sends message
      const call3 = handlePreInvocation({ conversationId: 'director-conv', lastUserInput: '第 #3 楼 · 开始演绎', transcriptPath }, storage);
      expect(call3.injectSteps).toBeUndefined();
      // Call 4: right after manage_subagents(kill) returns -> MUST still return {} (zero duplicate prompt injection!)
      const call4 = handlePreInvocation({ conversationId: 'director-conv', lastUserInput: '第 #3 楼 · 开始演绎', transcriptPath }, storage);
      expect(call4.injectSteps).toBeUndefined();
      expect(storage.getSession('default').pendingDirectorInput).toBeUndefined();

      // 9. `/rp off` unbinds this window -> subsequent messages return {} with zero RP injection
      const rpOff = handlePreInvocation(
        { conversationId: 'director-conv', lastUserInput: '/rp off', invocationNum: 1 },
        storage,
      );
      expect(rpOff.injectSteps).toBeUndefined();
      expect(storage.getSession('director-conv').rpModeActive).toBe(false);
      const afterOff = handlePreInvocation(
        { conversationId: 'director-conv', lastUserInput: '继续', invocationNum: 1 },
        storage,
      );
      expect(afterOff.injectSteps).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents P0-1 cross-turn hijacking by orphaned stagedSidePaneInput from unbound or earlier turns', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-p01-'));
    try {
      const storage = new TavernStorage(tmpDir);
      storage.saveCard({
        id: 'card-a',
        name: 'Alice',
        description: 'Heroine',
        personality: '',
        scenario: '',
        firstMessage: 'Hi',
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      storage.saveConfig({ enabled: true, directorMode: true, activeCardId: 'card-a' });

      // A1: Side-pane stages text while window is NOT bound via /rp
      const shared1 = storage.getSession('default');
      shared1.stagedSidePaneInput = 'OLD STAGED TEXT (card A)';
      shared1.stagedSidePaneInputAt = Date.now();
      storage.saveSession(shared1);

      const unboundRes = handlePreInvocation(
        { conversationId: 'fresh-win', lastUserInput: '第 #1 楼 · 开始演绎', invocationNum: 1 },
        storage,
      );
      expect(unboundRes.injectSteps).toBeUndefined();
      // Orphaned staged input is immediately cleared when triggered on an unbound window
      expect(storage.getSession('default').stagedSidePaneInput).toBeUndefined();

      // Even if a fresh staged input was left around before `/rp` binding, `/rp` clears it
      const shared2 = storage.getSession('default');
      shared2.stagedSidePaneInput = 'STALE BEFORE RP';
      shared2.stagedSidePaneInputAt = Date.now();
      storage.saveSession(shared2);

      handlePreInvocation({ conversationId: 'fresh-win', lastUserInput: '/rp', invocationNum: 1 }, storage);
      expect(storage.getSession('default').stagedSidePaneInput).toBeUndefined();

      // A2: Even inside an already-bound RP window, if stale stagedSidePaneInput exists and the user
      // types a real message directly in the main chatbox (not a side-pane placeholder),
      // pendingDirectorInput MUST use the real message and clear stale stagedSidePaneInput.
      const shared3 = storage.getSession('default');
      shared3.stagedSidePaneInput = 'OLD STAGED TEXT (card A)';
      shared3.stagedSidePaneInputAt = Date.now();
      storage.saveSession(shared3);

      const boundRealRes = handlePreInvocation(
        { conversationId: 'fresh-win', lastUserInput: '今晚我们去哪？', invocationNum: 1 },
        storage,
      );
      expect(boundRealRes.injectSteps).toBeDefined();
      const afterReal = storage.getSession('default');
      expect(afterReal.pendingDirectorInput).toBe('今晚我们去哪？');
      expect(afterReal.lastUserInputForCommit).toBe('今晚我们去哪？');
      expect(afterReal.stagedSidePaneInput).toBeUndefined();

      // P0-3: Orphaned or expired side-pane placeholder MUST be rejected (never stored as pendingDirectorInput)
      const expiredPlaceholder = handlePreInvocation(
        { conversationId: 'fresh-win', lastUserInput: '第 #2 楼 · 开始演绎', invocationNum: 1 },
        storage,
      );
      expect(expiredPlaceholder.injectSteps).toBeUndefined();
      expect(storage.getSession('default').pendingDirectorInput).toBe('今晚我们去哪？');

      const sharedExpired = storage.getSession('default');
      sharedExpired.stagedSidePaneInput = 'TOO OLD';
      sharedExpired.stagedSidePaneInputAt = Date.now() - 400_000;
      storage.saveSession(sharedExpired);
      const stalePlaceholder = handlePreInvocation(
        { conversationId: 'fresh-win', lastUserInput: '第 #3 楼 · 开始演绎', invocationNum: 1 },
        storage,
      );
      expect(stalePlaceholder.injectSteps).toBeUndefined();
      expect(storage.getSession('default').pendingDirectorInput).toBe('今晚我们去哪？');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('sandbox-shim inline script escape safety', () => {
  it('loads the shim before helper scripts containing literal document tags', () => {
    const options = { widgetId: 'helpers', charName: 'Alice', userName: 'User', statData: {} };
    const stage = buildHelperScriptsStageHtml([{
      name: 'example',
      content: '// Styling the <html> element.\nconst template = "<head></head>";',
    }]);
    const doc = buildSandboxedSrcDoc(stage, options);
    expect(doc).toContain('</head><body>' + stage + '</body>');
    expect(doc.indexOf('window.TavernHelper =')).toBeLessThan(doc.indexOf(stage));

    const prefix = '<!DOCTYPE html><!-- <head> --><HTML lang="zh"><HEAD data-label="a > b">';
    const body = '<title>Hello</title></HEAD><body>Text</body></HTML>';
    const fullDoc = buildSandboxedSrcDoc(prefix + body, options);
    expect(fullDoc.startsWith(prefix + '<meta name="referrer"')).toBe(true);
    expect(fullDoc.endsWith(body)).toBe(true);

    const headless = '<html lang="zh"><body><script>const template = "<head>";</script></body></html>';
    const withHead = buildSandboxedSrcDoc(headless, options);
    expect(withHead.startsWith('<html lang="zh"><head>')).toBe(true);
    expect(withHead.endsWith('</head>' + headless.slice(headless.indexOf('<body>')))).toBe(true);
  });

  it('escapes </script>, </SCRIPT>, and <!-- in all serialized payloads so HTML5 never truncates the shim', () => {
    const evil = '</script><script>window.__ESCAPED__=1;</script></SCRIPT><!-- comment -->';
    expect(safeJsonForInlineScript(evil)).not.toContain('</script>');
    expect(safeJsonForInlineScript(evil)).not.toContain('<');

    const doc = buildSandboxedSrcDoc('<div id="ok">widget</div>', {
      widgetId: `w-${evil}`,
      charName: `Char ${evil}`,
      userName: `User ${evil}`,
      statData: { note: evil, nested: { html: '<script>x</script>' } },
      currentMessageId: 0,
      currentNarrative: `Opening ${evil}`,
      greetings: [`Opening 0 ${evil}`, `Opening 1 ${evil}`],
      activeGreetingIndex: 0,
      storyTurns: [{ index: 1, userMessage: evil, narrative: `Turn 1 ${evil}` }],
      customExtensions: {
        regex_scripts: [{ replaceString: `<style>body{}</style><script>alert(1)</script>` }],
        tavern_helper: { scripts: [{ name: 'zod', content: `const s = "${evil}";` }] },
      },
    });

    // Extract the very first <script>...</script> block (the entire shim runtime)
    const firstOpen = doc.indexOf('<script>');
    const firstClose = doc.indexOf('</script>');
    expect(firstOpen).toBeGreaterThan(-1);
    expect(firstClose).toBeGreaterThan(firstOpen);

    const shimJs = doc.slice(firstOpen + '<script>'.length, firstClose);
    // The shim must contain the entire runtime all the way to its closing IIFE, never truncated early
    expect(shimJs).toContain('window.TavernHelper');
    expect(shimJs).toContain('window.Mvu');
    expect(shimJs).toContain('schedulePostH');
    // Must parse as 100% valid JavaScript with zero SyntaxError
    expect(() => new Function(shimJs)).not.toThrow();
  });

  it('keeps reporting height while a nested iframe owns its resize cycle', async () => {
    const vm = await import('node:vm');
    const doc = buildSandboxedSrcDoc('<section></section>', {
      widgetId: 'nested-frame', charName: '', userName: '', statData: {},
    });
    const shim = doc.slice(doc.indexOf('<script>') + '<script>'.length, doc.indexOf('</script>'));
    let height = 100;
    let nestedFrame: object | null = null;
    const section = {
      tagName: 'SECTION',
      getBoundingClientRect: () => ({ height, bottom: height, width: 100 }),
    };
    const body = { children: [section], querySelector: (tag: string) => tag === 'iframe' ? nestedFrame : null };
    const observed = new Set<object>();
    const heights: number[] = [];
    const frames: Array<() => void> = [];
    const flushFrame = () => {
      expect(frames).toHaveLength(1);
      frames.shift()!();
    };
    let notifyResize!: () => void;
    let notifyMutation!: (records: Array<{ type: string }>) => void;
    let mutationSubscription: { target: object; options: MutationObserverInit } | undefined;
    const window = Object.assign(new EventTarget(), {
      parent: {
        postMessage(msg: { type: string; height: number }) {
          if (msg.type === 'tavern:resize') heights.push(msg.height);
        },
      },
      getComputedStyle: () => ({}),
    });
    vm.runInNewContext(shim, {
      window, document: Object.assign(new EventTarget(), { body }),
      requestAnimationFrame: (callback: () => void) => frames.push(callback),
      setTimeout: () => 0,
      ResizeObserver: class {
        constructor(callback: typeof notifyResize) { notifyResize = callback; }
        observe(target: object) { observed.add(target); }
        disconnect() { observed.clear(); }
      },
      MutationObserver: class {
        constructor(callback: typeof notifyMutation) { notifyMutation = callback; }
        observe(target: object, options: MutationObserverInit) {
          mutationSubscription = { target, options };
        }
      },
    });

    window.dispatchEvent(new Event('DOMContentLoaded'));
    expect(observed).toEqual(new Set([body, section]));
    notifyResize();
    notifyResize();
    expect(heights).toEqual([]);
    flushFrame();
    expect(heights).toEqual([100]);
    expect(mutationSubscription).toMatchObject({
      target: body,
      options: { subtree: true, childList: true, attributes: true, attributeFilter: expect.arrayContaining(['height']) },
    });

    nestedFrame = {};
    height = 250;
    notifyMutation([{ type: 'childList' }]);
    expect(observed.size).toBe(0);
    flushFrame();
    height = 360;
    notifyMutation([{ type: 'attributes' }]);
    flushFrame();

    nestedFrame = null;
    height = 100;
    notifyMutation([{ type: 'childList' }]);
    expect(observed).toEqual(new Set([body, section]));
    flushFrame();
    expect(heights).toEqual([100, 250, 360, 100]);
  });

  it('executes Tier-1 & Tier-2 JS-Slash-Runner APIs (variables, macros, slash, events, worldbooks)', async () => {
    const vm = await import('node:vm');
    const doc = buildSandboxedSrcDoc('<div id="ok"></div>', {
      widgetId: 'w-test-api',
      charName: 'Alice',
      userName: 'Master',
      statData: { hp: 100, nested: { a: 1 } },
      currentMessageId: 2,
      storyTurns: [{ index: 1, narrative: 'Turn 1' }, { index: 2, narrative: 'Turn 2' }],
      charWorldbookName: 'AliceBook',
      charData: { name: 'Alice', description: 'Heroine', tags: ['rpg'] },
      worldbooks: [
        {
          id: 'wb-1',
          name: 'AliceBook',
          isEmbedded: true,
          entries: [
            { uid: '1', name: 'Origin', comment: 'Origin', enabled: true, content: 'Born in spring', keys: ['spring'], constant: false, order: 10 },
          ],
        },
        {
          id: 'wb-2',
          name: 'GlobalLore',
          isEmbedded: false,
          entries: [],
        },
      ],
    });

    const firstOpen = doc.indexOf('<script>');
    const firstClose = doc.indexOf('</script>');
    const shimJs = doc.slice(firstOpen + '<script>'.length, firstClose);

    const posted: Array<Record<string, unknown>> = [];
    const msgListeners: Array<(evt: { data: unknown }) => void> = [];
    const fakeWindow: Record<string, unknown> = {
      parent: { postMessage: (msg: Record<string, unknown>) => posted.push(msg) },
      addEventListener: (type: string, fn: (evt: { data: unknown }) => void) => {
        if (type === 'message') msgListeners.push(fn);
      },
      innerHeight: 600,
      scrollY: 0,
      getComputedStyle: () => ({ paddingBottom: '0', marginBottom: '0', position: 'static', display: 'block', getPropertyValue: () => '' }),
    };
    const fakeDoc = {
      readyState: 'complete',
      body: { children: [], offsetHeight: 100 },
      addEventListener: () => {},
      dispatchEvent: () => {},
      querySelectorAll: () => [],
    };
    const sandbox = vm.createContext({
      window: fakeWindow,
      document: fakeDoc,
      console,
      setTimeout,
      clearTimeout,
      Promise,
      Map,
      Set,
      Symbol,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Math,
      Date,
      RegExp,
      Element: class {},
      NodeList: class {},
      HTMLCollection: class {},
      Event: class { constructor(public type: string) {} },
    });
    vm.runInContext(shimJs, sandbox);

    const TH = fakeWindow.TavernHelper as Record<string, any>;
    expect(fakeWindow.initializeGlobal).toBe(TH.initializeGlobal);
    expect(fakeWindow.waitGlobalInitialized).toBe(TH.waitGlobalInitialized);
    const received: unknown[] = [];
    const first = TH.waitGlobalInitialized('calendar').then((value: unknown) => received.push(value));
    const second = TH.waitGlobalInitialized('calendar').then((value: unknown) => received.push(value));
    TH.initializeGlobal('anotherService', false);
    await Promise.resolve();
    expect(received).toEqual([]);
    const calendar = { day: () => 1 };
    TH.initializeGlobal('calendar', calendar);
    await Promise.all([first, second]);
    expect(received).toEqual([calendar, calendar]);
    expect(fakeWindow.calendar).toBe(calendar);
    expect(await TH.waitGlobalInitialized('calendar')).toBe(calendar);
    expect(await TH.waitGlobalInitialized('Mvu')).toBe(fakeWindow.Mvu);
    TH.initializeGlobal('calendar', 0);
    expect(await TH.waitGlobalInitialized('calendar')).toBe(0);
    expect(TH.tavern_events.GENERATION_ENDED).toBe('generation_ended');
    expect(TH.iframe_events.GENERATION_ENDED).toBe('js_generation_ended');
    expect(TH.tavern_events.CHAT_CHANGED).toBe('chat_id_changed');
    expect(TH.tavern_events.GENERATION_AFTER_COMMANDS).toBe('GENERATION_AFTER_COMMANDS');
    expect(TH.tavern_events.MESSAGE_UPDATED).toBe('message_updated');
    expect(TH.tavern_events.MESSAGE_SWIPED).toBe('message_swiped');
    expect(TH.tavern_events.MESSAGE_EDITED).toBe('message_edited');
    expect(TH.tavern_events.GENERATION_STOPPED).toBe('generation_stopped');
    expect(TH.tavern_events.CHARACTER_DELETED).toBe('characterDeleted');
    expect(TH.iframe_events.MESSAGE_IFRAME_RENDER_STARTED).toBe('message_iframe_render_started');
    expect(TH.getScriptId()).toBe('w-test-api');
    expect(TH.getCurrentCharacterName()).toBe('Alice');
    expect(TH.getCharData().description).toBe('Heroine');

    // Variable APIs: insertVariables does not overwrite existing keys, path insertOrAssignVariables & deleteVariable work
    TH.insertVariables({ hp: 999, mp: 50, nested: { a: 2, b: 3 } });
    expect(TH.getVariable('hp')).toBe(100);
    expect(TH.getVariable('mp')).toBe(50);
    expect(TH.getVariable('nested.a')).toBe(1);
    expect(TH.getVariable('nested.b')).toBe(3);

    TH.insertOrAssignVariables('stat_data.hp', 80);
    expect(TH.getVariable('hp')).toBe(80);
    const delRes = TH.deleteVariable('mp');
    expect(delRes.delete_occurred).toBe(true);
    expect(TH.getVariable('mp')).toBeUndefined();

    // Macros
    expect(TH.substitudeMacros('{{char}} greets {{user}} (HP={{getvar::hp}}, id={{lastMessageId}})')).toBe(
      'Alice greets Master (HP=80, id=2)',
    );
    expect(TH.substituteMacros('{{char}}')).toBe('Alice');

    // Slash commands (/setvar, /addvar, /getvar, /echo)
    const slashOut = await TH.triggerSlash('/setvar key=gold 50 || /addvar key=gold 25 || /getvar key=gold');
    expect(slashOut).toBe('75');
    expect(TH.getVariable('gold')).toBe(75);
    await TH.triggerSlash('/echo Hello {{char}}');
    expect(posted.some((m) => m.type === 'tavern:toast' && m.text === 'Hello Alice')).toBe(true);

    // Events ordering & lifecycle dispatch on turnCountChanged
    const order: string[] = [];
    TH.eventOn(TH.tavern_events.GENERATION_ENDED, (id: number) => order.push(`second:${id}`));
    TH.eventMakeFirst(TH.tavern_events.GENERATION_ENDED, (id: number) => order.push(`first:${id}`));
    for (const l of msgListeners) {
      l({ data: { type: 'tavern:statSync', statData: { hp: 70 }, turnCountChanged: true, lastMessageId: 3 } });
    }
    expect(order).toEqual(['first:3', 'second:3']);

    // Worldbook read/write APIs
    expect(TH.getWorldbookNames()).toEqual(['AliceBook', 'GlobalLore']);
    expect(TH.getCharWorldbookNames()).toEqual({ primary: 'AliceBook', additional: ['GlobalLore'] });
    const initialWb = await TH.getWorldbook('AliceBook');
    expect(initialWb).toHaveLength(1);
    expect(initialWb[0].name).toBe('Origin');

    const created = await TH.createWorldbookEntries('AliceBook', [{ name: 'Sword', keys: ['sword'], content: 'Sharp blade' }]);
    expect(created.worldbook).toHaveLength(2);
    expect(created.new_entries[0].name).toBe('Sword');

    await TH.updateWorldbookWith('AliceBook', (entries: Array<Record<string, unknown>>) => {
      entries[0].content = 'Updated origin';
      return entries;
    });
    const afterUpdate = await TH.getWorldbook('AliceBook');
    expect(afterUpdate[0].content).toBe('Updated origin');

    const delWb = await TH.deleteWorldbookEntries('AliceBook', (e: Record<string, unknown>) => e.name === 'Sword');
    expect(delWb.deleted_entries).toHaveLength(1);
    expect(delWb.worldbook).toHaveLength(1);
    expect(posted.some((m) => m.type === 'tavern:worldbookReplace' && m.bookName === 'AliceBook')).toBe(true);
  });

  it('fetches worldbooks on-demand via postMessage without truncation and blocks overwrite when missing', async () => {
    const vm = await import('node:vm');
    const doc = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-ondemand',
      charName: 'Alice',
      userName: 'Master',
      statData: {},
      worldbookNames: ['HugeBook', 'MissingBook'],
      charWorldbookName: 'HugeBook',
    });
    const firstOpen = doc.indexOf('<script>');
    const firstClose = doc.indexOf('</script>');
    const shimJs = doc.slice(firstOpen + '<script>'.length, firstClose);

    const posted: Array<Record<string, unknown>> = [];
    const msgListeners: Array<(evt: { data: unknown }) => void> = [];
    const fakeWindow: Record<string, unknown> = {
      parent: {
        postMessage: (msg: Record<string, unknown>) => {
          posted.push(msg);
          if (msg.type === 'tavern:worldbookGet') {
            const found = msg.bookName === 'HugeBook';
            const entries = found ? [{ uid: '99', name: 'BigEntry', content: 'A'.repeat(1000), keys: ['big'], enabled: true }] : [];
            setTimeout(() => {
              for (const l of msgListeners) {
                l({ data: { type: 'tavern:worldbookResponse', requestId: msg.requestId, bookName: msg.bookName, found, entries } });
              }
            }, 0);
          }
        },
      },
      addEventListener: (type: string, fn: (evt: { data: unknown }) => void) => {
        if (type === 'message') msgListeners.push(fn);
      },
      innerHeight: 600,
      scrollY: 0,
      getComputedStyle: () => ({ paddingBottom: '0', marginBottom: '0', position: 'static', display: 'block', getPropertyValue: () => '' }),
    };
    const sandbox = vm.createContext({
      window: fakeWindow,
      document: { readyState: 'complete', body: { children: [], offsetHeight: 100 }, addEventListener: () => {}, dispatchEvent: () => {}, querySelectorAll: () => [] },
      console, setTimeout, clearTimeout, Promise, Map, Set, Symbol, JSON, Object, Array, Number, String, Boolean, Math, Date, RegExp,
      Element: class {}, NodeList: class {}, HTMLCollection: class {}, Event: class { constructor(public type: string) {} },
    });
    vm.runInContext(shimJs, sandbox);

    const TH = fakeWindow.TavernHelper as Record<string, any>;
    expect(TH.getWorldbookNames()).toEqual(['HugeBook', 'MissingBook']);
    expect(TH.getCharWorldbookNames()).toEqual({ primary: 'HugeBook', additional: ['MissingBook'] });

    const fetched = await TH.getWorldbook('HugeBook');
    expect(fetched).toHaveLength(1);
    expect(fetched[0].content).toHaveLength(1000);

    // P0-1: replaceWorldbook(undefined) and replaceWorldbook([]) on non-empty book MUST reject without posting
    await expect(TH.replaceWorldbook('HugeBook', undefined)).rejects.toThrow(/requires an array/);
    await expect(TH.replaceWorldbook('HugeBook', [])).rejects.toThrow(/Refusing to empty/);
    expect(posted.some((m) => m.type === 'tavern:worldbookReplace' && m.bookName === 'HugeBook')).toBe(false);
    expect((await TH.getWorldbook('HugeBook'))).toHaveLength(1);

    // P0-2: Missing / unloaded worldbook MUST reject on getWorldbook and block blind replaceWorldbook
    await expect(TH.getWorldbook('MissingBook')).rejects.toThrow(/Worldbook not found/);
    await expect(TH.replaceWorldbook('MissingBook', [{ name: 'Blind', content: 'x' }])).rejects.toThrow(/must be loaded/);
    await expect(TH.createWorldbookEntries('MissingBook', [{ name: 'ShouldNotOverwrite', content: 'x' }])).rejects.toThrow(/Worldbook not found/);
    expect(posted.some((m) => m.type === 'tavern:worldbookReplace' && m.bookName === 'MissingBook')).toBe(false);
  });

  it('syncs mutable CHAT/LAST_MESSAGE_ID on new turns (P1-1) and suppresses duplicate statSync/echo events (P1-2)', async () => {
    const vm = await import('node:vm');
    const doc = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-p1',
      charName: 'Alice',
      userName: 'Master',
      statData: { hp: 100 },
      currentMessageId: 2,
      storyTurns: [{ index: 1, narrative: 'Turn 1' }, { index: 2, narrative: 'Turn 2' }],
    });
    const firstOpen = doc.indexOf('<script>');
    const firstClose = doc.indexOf('</script>');
    const shimJs = doc.slice(firstOpen + '<script>'.length, firstClose);

    const msgListeners: Array<(evt: { data: unknown }) => void> = [];
    const fakeWindow: Record<string, unknown> = {
      parent: { postMessage: () => {} },
      addEventListener: (type: string, fn: (evt: { data: unknown }) => void) => {
        if (type === 'message') msgListeners.push(fn);
      },
      innerHeight: 600,
      scrollY: 0,
      getComputedStyle: () => ({ paddingBottom: '0', marginBottom: '0', position: 'static', display: 'block', getPropertyValue: () => '' }),
    };
    const sandbox = vm.createContext({
      window: fakeWindow,
      document: { readyState: 'complete', body: { children: [], offsetHeight: 100 }, addEventListener: () => {}, dispatchEvent: () => {}, querySelectorAll: () => [] },
      console, setTimeout, clearTimeout, Promise, Map, Set, Symbol, JSON, Object, Array, Number, String, Boolean, Math, Date, RegExp,
      Element: class {}, NodeList: class {}, HTMLCollection: class {}, Event: class { constructor(public type: string) {} },
    });
    vm.runInContext(shimJs, sandbox);

    const TH = fakeWindow.TavernHelper as Record<string, any>;
    let msgRecvCount = 0;
    let varUpdCount = 0;
    let seenTurn3InEvent = '';
    TH.eventOn(TH.tavern_events.MESSAGE_RECEIVED, (id: number) => {
      msgRecvCount += 1;
      seenTurn3InEvent = TH.getChatMessages(id)?.[0]?.message ?? '';
    });
    TH.eventOn('VARIABLES_UPDATED', () => {
      varUpdCount += 1;
    });

    // P1-2: Local variable write fires VARIABLES_UPDATED once; parent echo with identical statData MUST NOT re-fire VARIABLES_UPDATED or MESSAGE_RECEIVED
    TH.insertOrAssignVariables('hp', 85);
    expect(varUpdCount).toBe(1);
    for (const l of msgListeners) {
      l({ data: { type: 'tavern:statSync', statData: { hp: 85 }, turnCountChanged: false, lastMessageId: 2 } });
    }
    expect(varUpdCount).toBe(1);
    expect(msgRecvCount).toBe(0);

    // P1-1: New turn sync updates CHAT & LAST_MESSAGE_ID BEFORE firing MESSAGE_RECEIVED
    for (const l of msgListeners) {
      l({
        data: {
          type: 'tavern:statSync',
          statData: { hp: 70 },
          turnCountChanged: true,
          lastMessageId: 3,
          latestTurn: { index: 3, narrative: 'Turn 3 prose' },
        },
      });
    }
    expect(msgRecvCount).toBe(1);
    expect(varUpdCount).toBe(2);
    expect(TH.getLastMessageId()).toBe(3);
    expect(TH.substitudeMacros('{{lastMessageId}}')).toBe('3');
    expect(seenTurn3InEvent).toBe('Turn 3 prose');
    expect(TH.getChatMessages(-1)[0].message).toBe('Turn 3 prose');
  });

  it('supports switching directorSubagentType between pure story-writer, enhanced suite, and built-in self', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-director-subagent-type-'));
    try {
      const storage = new TavernStorage(tmpDir);
      expect(storage.getConfig().directorSubagentType).toBe('story-writer');
      expect(storage.getConfig().enhancedSubagentAcknowledged).toBe(false);

      storage.saveCard({
        id: 'card-1',
        name: 'Shizi',
        description: 'Maid',
        personality: 'Warm',
        scenario: 'Study',
        firstMessage: 'Hello.',
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      storage.saveConfig({
        enabled: true,
        directorMode: true,
        activeCardId: 'card-1',
      });

      handlePreInvocation({ conversationId: 'dir-switch', lastUserInput: '/rp', invocationNum: 1 }, storage);
      const defaultDispatch = handlePreInvocation(
        { conversationId: 'dir-switch', lastUserInput: '推门进入书房', invocationNum: 2 },
        storage,
      );
      expect(defaultDispatch.injectSteps?.[0].systemMessage.systemMessage).toContain('TypeName="story-writer"');

      // Switch to enhanced suite (routes both writer and QRF/analyzer to -enhanced, and includes post-commit note when TableDB is ON)
      storage.saveConfig({
        directorSubagentType: 'story-writer-enhanced',
        enhancedSubagentAcknowledged: true,
        tableDatabase: {
          enabled: true,
          autoUpdateFrequency: 1,
          autoUpdateThreshold: 3,
          updateBatchSize: 3,
          skipUpdateFloors: 0,
          recentChronicleBlueLightCount: 3,
          specialIndexLockEnabled: true,
          worldbookTokenBudget: 16384,
        },
        plotPlanner: { enabled: true, contextTurns: 6, includeTableDbContext: false, enableChronicleRecall: false, customPrompt: '' },
      });
      const enhancedDispatch = handlePreInvocation(
        { conversationId: 'dir-switch', lastUserInput: '翻开桌上的日记', invocationNum: 3 },
        storage,
      );
      const enhancedMsg = enhancedDispatch.injectSteps?.[0].systemMessage.systemMessage ?? '';
      expect(enhancedMsg).toContain('TypeName="story-analyzer-enhanced"');
      expect(enhancedMsg).toContain('TypeName="story-writer-enhanced"');
      expect(enhancedMsg).toContain('[PENDING_ANALYSIS:');

      // Unrelated window subagent MUST NOT hijack queued background analyzer jobs
      const foreignSubagent = handleSessionStart(
        { conversationId: 'foreign-child', rootConversationId: 'unrelated-coding-win', lastUserInput: 'Run code search' },
        storage,
      );
      expect(foreignSubagent.injectSteps).toBeUndefined();

      // Empty-queue manual trigger placeholder stays silent and never leaks into story-writer
      const sharedForEmpty = storage.getSession('default');
      sharedForEmpty.pendingAnalyzerQueue = undefined;
      sharedForEmpty.activeAnalyzerJob = undefined;
      sharedForEmpty.pendingDirectorInput = undefined;
      storage.saveSession(sharedForEmpty);
      const emptyTrigger = handlePreInvocation(
        { conversationId: 'dir-switch', lastUserInput: '第 #记忆库 · 执行结构化记忆填表', invocationNum: 4 },
        storage,
      );
      expect(emptyTrigger.injectSteps).toBeUndefined();
      expect(storage.getSession('default').pendingDirectorInput).toBeUndefined();

      // Switch to optional built-in self with background engines OFF (zero extra analysis note)
      storage.saveConfig({
        directorSubagentType: 'self',
        tableDatabase: {
          enabled: false,
          autoUpdateFrequency: 1,
          autoUpdateThreshold: 3,
          updateBatchSize: 3,
          skipUpdateFloors: 0,
          recentChronicleBlueLightCount: 3,
          specialIndexLockEnabled: true,
          worldbookTokenBudget: 16384,
        },
        plotPlanner: { enabled: false, contextTurns: 6, includeTableDbContext: false, enableChronicleRecall: false, customPrompt: '' },
      });
      const selfDispatch = handlePreInvocation(
        { conversationId: 'dir-switch', lastUserInput: '坐下喝茶', invocationNum: 5 },
        storage,
      );
      const selfMsg = selfDispatch.injectSteps?.[0].systemMessage.systemMessage ?? '';
      expect(selfMsg).toContain('TypeName="self"');
      expect(selfMsg).not.toContain('[PENDING_ANALYSIS:');

      // Verify pure vs enhanced agent manifests (and no main-agent enhanced bypass)
      const agentsDir = path.resolve(process.cwd(), 'plugin', 'agents');
      expect(fs.existsSync(path.join(agentsDir, 'story-director-enhanced.md'))).toBe(false);
      for (const pureFile of ['story-director.md', 'story-writer.md', 'story-analyzer.md']) {
        const text = fs.readFileSync(path.join(agentsDir, pureFile), 'utf8');
        expect(text).not.toContain('系统安全边界');
      }
      for (const enhancedFile of ['story-writer-enhanced.md', 'story-analyzer-enhanced.md']) {
        const text = fs.readFileSync(path.join(agentsDir, enhancedFile), 'utf8');
        expect(text).toContain('1o-11');
        expect(text).not.toContain('l0-1i');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('isolates variable scopes, preserves per-floor statData, aligns MVU mag_* events, injects YAML & P1 helpers', async () => {
    const vm = await import('node:vm');
    const jsYaml = await import('js-yaml');
    const doc = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'w-phase1',
      charName: 'Shizi',
      userName: 'Master',
      statData: { hp: 80, gold: 200 },
      currentMessageId: 2,
      worldbookNames: ['MainLore', 'ExtraLore'],
      charWorldbookName: 'MainLore',
      storyTurns: [
        { index: 1, narrative: 'Floor 1 prose', statData: { hp: 100, gold: 50 } },
        { index: 2, narrative: 'Floor 2 prose', statData: { hp: 80, gold: 200 } },
      ],
    });
    const firstOpen = doc.indexOf('<script>');
    const firstClose = doc.indexOf('</script>');
    const shimJs = doc.slice(firstOpen + '<script>'.length, firstClose);

    const posted: Array<Record<string, unknown>> = [];
    const warns: unknown[][] = [];
    const msgListeners: Array<(evt: { data: unknown }) => void> = [];
    const fakeWindow: Record<string, unknown> = {
      parent: {
        postMessage: (msg: Record<string, unknown>) => posted.push(msg),
        __TAVERN_YAML__: { ...jsYaml, parse: jsYaml.load, stringify: jsYaml.dump },
      },
      addEventListener: (type: string, fn: (evt: { data: unknown }) => void) => {
        if (type === 'message') msgListeners.push(fn);
      },
      innerHeight: 600,
      scrollY: 0,
      getComputedStyle: () => ({ paddingBottom: '0', marginBottom: '0', position: 'static', display: 'block', getPropertyValue: () => '' }),
    };
    const fakeConsole = {
      ...console,
      warn: (...args: unknown[]) => warns.push(args),
    };
    const sandbox = vm.createContext({
      window: fakeWindow,
      document: { readyState: 'complete', body: { children: [], offsetHeight: 100 }, addEventListener: () => {}, dispatchEvent: () => {}, querySelectorAll: () => [] },
      console: fakeConsole,
      setTimeout, clearTimeout, Promise, Map, Set, Symbol, JSON, Object, Array, Number, String, Boolean, Math, Date, RegExp,
      Element: class {}, NodeList: class {}, HTMLCollection: class {}, Event: class { constructor(public type: string) {} },
    });
    vm.runInContext(shimJs, sandbox);

    const TH = fakeWindow.TavernHelper as Record<string, any>;
    const Mvu = fakeWindow.Mvu as Record<string, any>;
    const YAML = fakeWindow.YAML as Record<string, any>;

    // P0-4: per-floor stat_data is preserved instead of flattened to global STAT
    expect(TH.getChatMessages(1)[0].data.stat_data).toEqual({ hp: 100, gold: 50 });
    expect(TH.getChatMessages(2)[0].data.stat_data).toEqual({ hp: 80, gold: 200 });
    expect(TH.getChatMessages(1)[0].extra).toEqual({});
    expect(TH.getChatMessages('1-2', { role: 'user' })).toEqual([]);
    expect(TH.getChatMessages('1-2', { role: 'assistant', hide_state: 'unhidden', include_swipes: true })).toHaveLength(2);
    expect(TH.getChatMessages('1-2', { include_swipes: true })[0].swipes).toEqual(['Floor 1 prose']);

    // P0-2: scope isolation — chat/script scopes start empty and never overwrite STAT
    expect(TH.getVariables({ type: 'chat' })).toEqual({});
    expect(TH.getVariables({ type: 'script' })).toEqual({});
    TH.replaceVariables({ theme: 'dark', initialized: true }, { type: 'script' });
    TH.updateVariablesWith((v: Record<string, unknown>) => {
      v.flag = 'ok';
      return v;
    }, { type: 'chat' });
    expect(TH.getVariables({ type: 'script' })).toEqual({ theme: 'dark', initialized: true });
    expect(TH.getVariables({ type: 'chat' })).toEqual({ flag: 'ok' });
    expect(TH.getVariables()).toEqual({ stat_data: { hp: 80, gold: 200 }, hp: 80, gold: 200 });
    expect(posted.some((m) => m.type === 'tavern:updateStat')).toBe(false);

    // P0-2 + P0-4: message-scoped read on historical floor succeeds; writing historical floor throws and never clobbers live STAT
    expect(TH.getVariables({ type: 'message', message_id: 1 }).stat_data).toEqual({ hp: 100, gold: 50 });
    expect(() => TH.replaceVariables({ hp: 95, gold: 60 }, { type: 'message', message_id: 1 })).toThrow(
      /active assistant message/i,
    );
    expect(TH.getVariables({ type: 'message', message_id: 1 }).stat_data).toEqual({ hp: 100, gold: 50 });
    expect(TH.getVariables().stat_data).toEqual({ hp: 80, gold: 200 });

    // P0-3: MVU event names match official MagVarUpdate mag_* constants & argument signatures
    expect(Mvu.events.VARIABLE_INITIALIZED).toBe('mag_variable_initialized');
    expect(Mvu.events.VARIABLE_UPDATE_STARTED).toBe('mag_variable_update_started');
    expect(Mvu.events.BEFORE_MESSAGE_UPDATE).toBe('mag_before_message_update');
    expect(Mvu.events.VARIABLE_UPDATE_ENDED).toBe('mag_variable_update_ended');

    const startedArgs: unknown[][] = [];
    const beforeMsgArgs: unknown[][] = [];
    const endedArgs: unknown[][] = [];
    TH.eventOn('mag_variable_update_started', (...args: unknown[]) => startedArgs.push(args));
    TH.eventOn('mag_before_message_update', (...args: unknown[]) => beforeMsgArgs.push(args));
    TH.eventOn('mag_variable_update_ended', (...args: unknown[]) => endedArgs.push(args));

    // First statSync triggers initialization, second triggers update lifecycle
    for (const l of msgListeners) {
      l({ data: { type: 'tavern:statSync', statData: { hp: 75, gold: 200 }, turnCountChanged: false, lastMessageId: 2 } });
    }
    for (const l of msgListeners) {
      l({
        data: {
          type: 'tavern:statSync',
          statData: { hp: 60, gold: 250 },
          turnCountChanged: true,
          lastMessageId: 3,
          latestTurn: { index: 3, narrative: 'Floor 3 battle' },
        },
      });
    }
    expect(startedArgs).toHaveLength(1);
    expect((startedArgs[0][0] as any).stat_data).toEqual({ hp: 75, gold: 200 });
    expect((beforeMsgArgs[0][0] as any).message_content).toBe('Floor 3 battle');
    expect(endedArgs.length).toBeGreaterThanOrEqual(1);
    expect((endedArgs[endedArgs.length - 1][0] as any).stat_data).toEqual({ hp: 60, gold: 250 });

    // P0-5: window.YAML parse & stringify
    expect(YAML.parse('hp: 60\nname: Shizi')).toEqual({ hp: 60, name: 'Shizi' });
    expect(YAML.stringify({ ok: true })).toContain('ok: true');

    // P1 helpers: versions, lorebook metadata, registerVariableSchema, unsupported slash warning
    expect(TH.getTavernHelperVersion()).toBe('4.12.2');
    expect(TH.getTavernVersion()).toBe('1.12.14');
    expect(TH.getCharLorebooks()).toEqual({ primary: 'MainLore', additional: ['ExtraLore'] });
    expect(TH.getLorebookSettings().selected_global_lorebooks).toEqual(['MainLore', 'ExtraLore']);
    expect(typeof fakeWindow.registerVariableSchema).toBe('function');

    await TH.triggerSlash('/totally-unknown-cmd abc');
    expect(warns.some((w) => String(w[0]).includes('Unsupported slash command'))).toBe(true);
  });

  it('syncs scopedVariables across iframes with originWidgetId/rev loop-guard and stable script keys without polluting stat_data', async () => {
    const vm = await import('node:vm');
    const { buildHelperScriptsStageHtml } = await import('../src/ui/sandbox-shim.js');

    // Verify stable per-index script IDs prevent duplicate-name collisions
    const stageHtml = buildHelperScriptsStageHtml([
      { name: 'dup', content: 'console.log(1);' },
      { name: 'dup', content: 'console.log(2);' },
    ]);
    expect(stageHtml).toContain('"script-0"');
    expect(stageHtml).toContain('"script-1"');

    const mountSandbox = (widgetId: string, initialScoped: Record<string, unknown>) => {
      const doc = buildSandboxedSrcDoc('<div id="box"></div>', {
        widgetId,
        charName: 'Shizi',
        userName: 'Master',
        statData: { hp: 100 },
        scopedVariables: initialScoped as any,
      });
      const shim = doc.slice(doc.indexOf('<script>') + '<script>'.length, doc.indexOf('</script>'));
      const posted: Array<Record<string, unknown>> = [];
      const listeners: Array<(e: { data: unknown }) => void> = [];
      const win: Record<string, unknown> = {
        parent: { postMessage: (m: Record<string, unknown>) => posted.push(m) },
        addEventListener: (ev: string, fn: (e: { data: unknown }) => void) => {
          if (ev === 'message') listeners.push(fn);
        },
        removeEventListener: () => {},
        dispatchEvent: () => true,
        getComputedStyle: () => ({}),
        location: { href: 'about:srcdoc' },
      };
      const ctx = {
        window: win,
        self: win,
        globalThis: win,
        document: {
          readyState: 'complete',
          body: { children: [], querySelector: () => null },
          addEventListener: () => {},
          dispatchEvent: () => true,
          querySelector: () => null,
          querySelectorAll: () => [],
        },
        console,
        setTimeout,
        clearTimeout,
        requestAnimationFrame: (cb: () => void) => cb(),
        Event: class { constructor(public type: string) {} },
        CustomEvent: class { constructor(public type: string, public detail?: unknown) {} },
      };
      vm.runInNewContext(shim, ctx);
      return {
        TH: win.TavernHelper as any,
        posted,
        deliver: (data: Record<string, unknown>) => listeners.forEach((l) => l({ data })),
      };
    };

    const frameA = mountSandbox('w-a', { chat: { battle_attr_cache: { atk: 42 } } });
    const frameB = mountSandbox('w-b', { chat: { battle_attr_cache: { atk: 42 } } });

    // Initial scopedVariables hydrated cleanly without touching stat_data
    expect(frameA.TH.getVariables({ type: 'chat' })).toEqual({ battle_attr_cache: { atk: 42 } });
    expect(frameA.TH.getVariables().stat_data).toEqual({ hp: 100 });

    let aEvents = 0;
    let bEvents = 0;
    frameA.TH.eventOn('VARIABLES_UPDATED', () => { aEvents += 1; });
    frameB.TH.eventOn('VARIABLES_UPDATED', () => { bEvents += 1; });

    // Frame A writes chat scope -> emits tavern:updateScopedVars (never tavern:updateStat)
    frameA.TH.insertOrAssignVariables({ battle_attr_cache: { atk: 99 }, dex_seen: ['dragon'] }, { type: 'chat' });
    const scopedMsg = frameA.posted.find((m) => m.type === 'tavern:updateScopedVars');
    expect(scopedMsg).toBeDefined();
    expect(scopedMsg?.scope).toBe('chat');
    expect(scopedMsg?.widgetId).toBe('w-a');
    expect(frameA.posted.some((m) => m.type === 'tavern:updateStat')).toBe(false);
    expect(aEvents).toBe(1); // local write emits once

    // Parent broadcasts rev=1 with originWidgetId='w-a' to both A and B
    const broadcastRev1 = {
      type: 'tavern:scopedVarsSync',
      originWidgetId: 'w-a',
      rev: 1,
      scope: 'chat',
      data: scopedMsg!.data,
    };
    frameA.deliver(broadcastRev1);
    frameB.deliver(broadcastRev1);

    // Frame B receives update & fires VARIABLES_UPDATED; Frame A suppresses duplicate event (loop-guard)
    expect(frameB.TH.getVariables({ type: 'chat' })).toEqual({
      battle_attr_cache: { atk: 99 },
      dex_seen: ['dragon'],
    });
    expect(bEvents).toBe(1);
    expect(aEvents).toBe(1);

    // Stale broadcast (rev=1 <= lastRev=1) is ignored by Frame B
    frameB.deliver({
      type: 'tavern:scopedVarsSync',
      originWidgetId: 'w-a',
      rev: 1,
      scope: 'chat',
      data: { battle_attr_cache: { atk: 1 } },
    });
    expect(frameB.TH.getVariables({ type: 'chat' })).toEqual({
      battle_attr_cache: { atk: 99 },
      dex_seen: ['dragon'],
    });
    expect(bEvents).toBe(1);
  });

  it('aligns JS-Slash-Runner event constants, normalizes message IDs, and relays cross-iframe events without loops', async () => {
    const mount = (widgetId: string) => {
      const srcDoc = buildSandboxedSrcDoc('<div>evt</div>', {
        widgetId,
        charName: 'Alice',
        userName: 'Master',
        statData: { hp: 100 },
        storyTurns: [{ index: 1, narrative: 'Turn 1' }],
      });
      const scriptMatch = srcDoc.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch).toBeTruthy();
      const posted: Array<Record<string, unknown>> = [];
      const msgListeners: Array<(e: { data: unknown; source?: unknown }) => void> = [];
      const fakeParent = { postMessage: (msg: Record<string, unknown>) => posted.push(msg) };
      const fakeWindow: Record<string, any> = {
        parent: fakeParent,
        addEventListener: (ev: string, fn: (e: { data: unknown; source?: unknown }) => void) => {
          if (ev === 'message') msgListeners.push(fn);
        },
      };
      const fakeDocument = {
        body: { scrollHeight: 100, children: [] },
        documentElement: { scrollHeight: 100 },
        addEventListener: () => {},
        dispatchEvent: () => true,
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      const runner = new Function('window', 'document', 'MutationObserver', scriptMatch![1]);
      runner(fakeWindow, fakeDocument, class { observe() {} });
      return {
        TH: fakeWindow.TavernHelper,
        posted,
        deliver: (data: Record<string, unknown>) => {
          for (const l of msgListeners) l({ data, source: fakeParent });
        },
      };
    };

    const frameA = mount('w-evt-a');
    const frameB = mount('w-evt-b');

    // 1. Exact ST / JS-Slash-Runner constants & single-fire on chat_id_changed
    const chatEvents: string[] = [];
    frameA.TH.eventOn('chat_id_changed', (id: string) => chatEvents.push(id));
    frameA.deliver({ type: 'tavern:chatChanged', chatId: 'slot-2' });
    expect(chatEvents).toEqual(['slot-2']);

    // 2. Message-ID normalization ('4' -> 4, 'invalid' skipped) on MESSAGE_UPDATED / EDITED / SWIPED
    const msgIds: number[] = [];
    const onMsgEvent = (id: number) => msgIds.push(id);
    frameA.TH.eventOn(frameA.TH.tavern_events.MESSAGE_UPDATED, onMsgEvent);
    frameA.TH.eventOn(frameA.TH.tavern_events.MESSAGE_EDITED, onMsgEvent);
    frameA.TH.eventOn(frameA.TH.tavern_events.MESSAGE_SWIPED, onMsgEvent);
    frameA.deliver({ type: 'tavern:hostEvent', originWidgetId: '', event: 'message_updated', args: ['4'] });
    frameA.deliver({ type: 'tavern:hostEvent', originWidgetId: '', event: 'message_edited', args: ['not-a-num'] });
    frameA.deliver({ type: 'tavern:hostEvent', originWidgetId: '', event: 'message_swiped', args: [0] });
    expect(msgIds).toEqual([4, 0]);

    // 3. eventClearListener removes handler across all channels; eventOnButton works
    frameA.TH.eventClearListener(onMsgEvent);
    frameA.deliver({ type: 'tavern:hostEvent', originWidgetId: '', event: 'message_updated', args: [9] });
    expect(msgIds).toEqual([4, 0]);

    let btnClicks = 0;
    frameA.TH.eventOnButton('OpenMenu', () => { btnClicks += 1; });
    frameA.deliver({ type: 'tavern:scriptButtonClick', scriptId: 'w-evt-a', buttonName: 'OpenMenu' });
    expect(btnClicks).toBe(1);

    // 4. Cross-iframe eventEmit -> tavern:eventBroadcast -> tavern:hostEvent relay without echo/loop
    const receivedA: unknown[] = [];
    const receivedB: unknown[] = [];
    frameA.TH.eventOn('custom_sync', async (payload: unknown) => { receivedA.push(payload); });
    frameB.TH.eventOn('custom_sync', (payload: unknown) => { receivedB.push(payload); });

    const beforeBCount = frameB.posted.length;
    await frameA.TH.eventEmit('custom_sync', { step: 42 });
    expect(receivedA).toEqual([{ step: 42 }]);

    const broadcast = frameA.posted.find((m) => m.type === 'tavern:eventBroadcast' && m.event === 'custom_sync');
    expect(broadcast).toBeTruthy();
    expect(broadcast!.args).toEqual([{ step: 42 }]);

    // Host relays to both A and B with originWidgetId='w-evt-a'
    const relayMsg = {
      type: 'tavern:hostEvent',
      originWidgetId: 'w-evt-a',
      event: broadcast!.event,
      args: broadcast!.args,
    };
    frameA.deliver(relayMsg);
    frameB.deliver(relayMsg);

    // A ignores self-origin; B receives exactly once and does NOT re-broadcast
    expect(receivedA).toEqual([{ step: 42 }]);
    expect(receivedB).toEqual([{ step: 42 }]);
    expect(frameB.posted.slice(beforeBCount).some((m) => m.type === 'tavern:eventBroadcast')).toBe(false);
  });

  it('supports worldbook slash commands with pipe chaining, /send || /trigger dedup, and Mvu.getMvuData({ message_id })', async () => {
    const srcDoc = buildSandboxedSrcDoc('<div>wb-slash</div>', {
      widgetId: 'w-wb-slash',
      charName: 'Alice',
      userName: 'Master',
      statData: { hp: 50 },
      storyTurns: [
        { index: 1, narrative: 'Turn 1', statData: { hp: 100 } },
        { index: 2, narrative: 'Turn 2', statData: { hp: 50 } },
      ],
      charWorldbookName: 'AliceBook',
      worldbookNames: ['AliceBook'],
      worldbooks: [
        {
          name: 'AliceBook',
          entries: [
            { uid: '1', name: 'Origin', comment: 'Origin', keys: ['origin'], content: 'Initial lore', enabled: true },
          ],
        },
      ],
    });
    const scriptMatch = srcDoc.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).toBeTruthy();
    const posted: Array<Record<string, unknown>> = [];
    const fakeWindow: Record<string, any> = {
      parent: { postMessage: (msg: Record<string, unknown>) => posted.push(msg) },
      addEventListener: () => {},
    };
    const fakeDocument = {
      body: { scrollHeight: 100, children: [] },
      documentElement: { scrollHeight: 100 },
      addEventListener: () => {},
      dispatchEvent: () => true,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const runner = new Function('window', 'document', 'MutationObserver', scriptMatch![1]);
    runner(fakeWindow, fakeDocument, class { observe() {} });

    const TH = fakeWindow.TavernHelper;
    const Mvu = fakeWindow.Mvu;

    // 1. /getcharbook
    expect(await TH.triggerSlash('/getcharbook')).toBe('AliceBook');

    // 2. Pipe chain: /findentry | /getentryfield
    const pipedContent = await TH.triggerSlash(
      '/findentry file="AliceBook" field=comment Origin | /getentryfield file="AliceBook" field=content',
    );
    expect(pipedContent).toBe('Initial lore');

    // 3. /setentryfield updates content and disable/enabled in sync
    await TH.triggerSlash('/setentryfield file="AliceBook" uid=1 field=content Updated via slash');
    expect(await TH.triggerSlash('/getentryfield file="AliceBook" field=content 1')).toBe('Updated via slash');
    await TH.triggerSlash('/setentryfield file="AliceBook" uid=1 field=disable true');
    expect(await TH.triggerSlash('/getentryfield file="AliceBook" field=disable 1')).toBe('true');
    expect(await TH.triggerSlash('/getentryfield file="AliceBook" field=enabled 1')).toBe('false');
    expect(posted.some((m) => m.type === 'tavern:worldbookReplace' && m.bookName === 'AliceBook')).toBe(true);

    // 3b. Explicit empty string "" in piped /setentryfield clears content instead of overwriting with {{pipe}}
    await TH.triggerSlash('/getcharbook | /setentryfield file="{{pipe}}" uid=1 field=content ""');
    expect(await TH.triggerSlash('/getentryfield file="AliceBook" field=content 1')).toBe('');

    // 4. /createentry returns new uid and persists in cache
    const newUid = await TH.triggerSlash('/createentry file="AliceBook" key="magic,staff" comment="Magic Staff" Glowing staff');
    expect(newUid).toBeTruthy();
    expect(await TH.triggerSlash(`/getentryfield file="AliceBook" field=content ${newUid}`)).toBe('Glowing staff');

    // 5. /send ... || /trigger swallows redundant trailing /trigger cleanly
    await TH.triggerSlash('/send Hello Alice || /trigger');
    const slashForward = posted.filter((m) => m.type === 'tavern:slash').at(-1);
    expect(slashForward?.cmd).toBe('/send Hello Alice');

    // 6. Mvu.getMvuData({ message_id }) works even when type: 'message' is omitted
    const histMvu = Mvu.getMvuData({ message_id: 1 });
    expect(histMvu.stat_data.hp).toBe(100);
    expect(Mvu.getMvuData().stat_data.hp).toBe(50);
  });

  it('fixes all 7 event-system audit findings (Mvu.events, legacy aliases, strict int ID, eventMakeLast, postH, 0-based host chat, iframe render events)', () => {
    const srcDoc = buildSandboxedSrcDoc('<div>audit</div>', {
      widgetId: 'w-audit-7',
      charName: 'Alice',
      userName: 'Master',
      currentMessageId: 1,
      statData: { hp: 80 },
      storyTurns: [{ index: 1, narrative: 'Turn 1' }],
    });
    const scriptMatch = srcDoc.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).toBeTruthy();

    const posted: Array<Record<string, unknown>> = [];
    const winListeners = new Map<string, Array<(e?: any) => void>>();
    const hostChat = [
      { is_user: false, is_system: false, mes: 'Opening', tavernTurnIndex: 0, variables: [{}] },
      { is_user: true, is_system: false, mes: 'Hi', variables: [{}] },
      { is_user: false, is_system: false, mes: 'Turn 1', tavernTurnIndex: 1, variables: [{ stat_data: { hp: 80 } }] },
    ];
    const fakeParent = {
      postMessage: (msg: Record<string, unknown>) => posted.push(msg),
      SillyTavern: { getContext: () => ({ chat: hostChat }) },
    };
    let mockHeight = 120;
    const fakeWindow: Record<string, any> = {
      parent: fakeParent,
      innerHeight: 0,
      scrollY: 0,
      getComputedStyle: () => ({ paddingBottom: '0', display: 'block', position: 'static', marginBottom: '0' }),
      addEventListener: (ev: string, fn: (e?: any) => void) => {
        const list = winListeners.get(ev) ?? [];
        list.push(fn);
        winListeners.set(ev, list);
      },
    };
    const fakeChild = {
      tagName: 'DIV',
      getBoundingClientRect: () => ({ top: 0, bottom: mockHeight, height: mockHeight }),
    };
    const fakeDocument = {
      body: {
        get scrollHeight() { return mockHeight; },
        children: [fakeChild],
        querySelector: () => null,
      },
      documentElement: { get scrollHeight() { return mockHeight; } },
      addEventListener: () => {},
      dispatchEvent: () => true,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const runner = new Function('window', 'document', 'MutationObserver', scriptMatch![1]);
    runner(fakeWindow, fakeDocument, class { observe() {} });

    const TH = fakeWindow.TavernHelper;
    const Mvu = fakeWindow.Mvu;
    const deliver = (data: Record<string, unknown>) => {
      for (const l of winListeners.get('message') ?? []) l({ data, source: fakeParent });
    };

    // #1: Mvu.events.MESSAGE_RECEIVED / MESSAGE_SENT align with tavern_events and fire on statSync
    expect(Mvu.events.MESSAGE_RECEIVED).toBe('message_received');
    expect(Mvu.events.MESSAGE_SENT).toBe('message_sent');
    let mvuRecv = 0;
    TH.eventOn(Mvu.events.MESSAGE_RECEIVED, () => { mvuRecv += 1; });
    deliver({ type: 'tavern:statSync', statData: { hp: 75 }, turnCountChanged: true, lastMessageId: 2 });
    expect(mvuRecv).toBe(1);

    // #2: Legacy event aliases ('CHAT_CHANGED' & 'chat_changed') still receive chat_id_changed without double-firing
    const chatHits: string[] = [];
    TH.eventOn('chat_id_changed', (id: string) => chatHits.push(`std:${id}`));
    TH.eventOn('chat_changed', (id: string) => chatHits.push(`old1:${id}`));
    TH.eventOn('CHAT_CHANGED', (id: string) => chatHits.push(`old2:${id}`));
    deliver({ type: 'tavern:chatChanged', chatId: 'slot-9' });
    expect(chatHits).toEqual(['std:slot-9', 'old1:slot-9', 'old2:slot-9']);

    // #3: Strict integer message_id rejects '7abc', {}, []
    const parsedIds: number[] = [];
    TH.eventOn(TH.tavern_events.MESSAGE_UPDATED, (id: number) => parsedIds.push(id));
    deliver({ type: 'tavern:hostEvent', originWidgetId: '', event: 'message_updated', args: ['7abc'] });
    deliver({ type: 'tavern:hostEvent', originWidgetId: '', event: 'message_updated', args: [{}] });
    deliver({ type: 'tavern:hostEvent', originWidgetId: '', event: 'message_updated', args: [[]] });
    deliver({ type: 'tavern:hostEvent', originWidgetId: '', event: 'message_updated', args: ['7'] });
    expect(parsedIds).toEqual([7]);

    // P1-1: eventMakeLast always runs after eventOn even when registered before eventOn
    const priOrder: string[] = [];
    TH.eventMakeLast('pri_evt', () => priOrder.push('last'));
    TH.eventOn('pri_evt', () => priOrder.push('on'));
    TH.eventMakeFirst('pri_evt', () => priOrder.push('first'));
    TH.eventEmit('pri_evt');
    expect(priOrder).toEqual(['first', 'on', 'last']);

    // P1-2: tavern:hostEvent invokes postH() so DOM height changes post tavern:resize
    mockHeight = 260;
    const beforeResize = posted.filter((m) => m.type === 'tavern:resize').length;
    deliver({ type: 'tavern:hostEvent', originWidgetId: '', event: 'message_updated', args: [2] });
    const afterResize = posted.filter((m) => m.type === 'tavern:resize');
    expect(afterResize.length).toBeGreaterThan(beforeResize);
    expect(afterResize.at(-1)?.height).toBe(260);

    // P1-3: Non-helper floor iframe shares 0-based host chat messageId sequence
    expect(TH.getLastMessageId()).toBe(2);
    expect(TH.getCurrentMessageId()).toBe(2);

    // P1-4: Floor iframe dispatches MESSAGE_IFRAME_RENDER_STARTED and MESSAGE_IFRAME_RENDER_ENDED
    const renderEvents: string[] = [];
    TH.eventOn(TH.iframe_events.MESSAGE_IFRAME_RENDER_STARTED, (w: string) => renderEvents.push(`start:${w}`));
    TH.eventOn(TH.iframe_events.MESSAGE_IFRAME_RENDER_ENDED, (w: string) => renderEvents.push(`end:${w}`));
    for (const l of winListeners.get('DOMContentLoaded') ?? []) l();
    for (const l of winListeners.get('load') ?? []) l();
    expect(renderEvents).toEqual(['start:w-audit-7', 'end:w-audit-7']);
  });
});
