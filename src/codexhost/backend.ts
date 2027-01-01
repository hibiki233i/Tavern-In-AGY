import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { proxyChatApi } from '../agy/external-api-proxy.js';
import { normalizeScriptButtons, withHelperScriptIds } from '../core/helper-scripts.js';
import type { ImportedSwipe, RegexScript, TavernHelperScript } from '../core/types.js';
import { ExternalRuns, maskApiKey, normalizeExternalApi, readApiKey, testExternalModels, writeApiKey,
  type ExternalTask, type ModelOverrides, type ProxyFn } from './external-api.js';
import { normalizeAnalyzerConfigData } from '../core/analyzer-config.js';
import { resolvePlotPlannerConfig, resolveTableDatabaseConfig } from '../core/table-db-types.js';
import { BUILTIN_SENSITIVE_WORDS, filterSensitiveWordsToBopomofo } from '../core/bopomofo-filter.js';
import { BUILTIN_PADDING_CORPUS } from '../core/prompt-padding.js';
import { archiveJson, parseArchive, stChatJsonl } from './archive.js';
import { clearInbox, IMAGE_LIMIT, ImageStore, imageTask, placeReference, takeInbox, type ImageBrief } from './images.js';
import { replacementChanges, replaceFields, type Replacement, type ReplacementSelection } from './card-replacement.js';
import * as editors from './editors.js';
import * as addons from './memory-addons.js';
import type { BackgroundJob, BackgroundJobKind } from './store.js';
import { editedGoals, goalsActive, goalState, parseDirectorOutput, patchGoalsConfig, plannedGoals,
  plotGoalsInfo, type PlotGoalRecord, type PlotGoalsConfig } from './plot-goals.js';
import { parseCharacterCardJson, parseCharacterCardPng } from '../core/card-parser.js';
import { getCardLibraryPage, indexCardLibrary } from '../core/card-library.js';
import { parseLorebookJson } from '../core/lorebook-engine.js';
import { extractMemorySummary, stripMemorySummaryTags } from '../core/memory-engine.js';
import { greetingForms, parseSillyTavernChatJsonl } from '../core/st-chat-importer.js';
import { carriesChapters, importPairedHistory, openingTemplate, pairedHistoryInfo,
  type PairedHistory } from './paired-history.js';
import { applyMvuUpdates, findMvuBlocks } from '../core/mvu-engine.js';
import { parsePresetJson } from '../core/preset-parser.js';
import { parseRegexImportJson } from '../core/regex-parser.js';
import { resolveRegexScripts } from '../core/regex-engine.js';
import { addSegment, withoutSlotTexts } from './breakdown.js';
import { initialVariables, templateBooks } from './prompt-template.js';
import { composePrompt, planningContext, promptFromParts, ensureHostEjsLoaded, hasEjsInStory, macroContext, displayTemplates, renderDisplayText, renderPlayerInput, renderOpening, resolveInitState,
  isHostEjsLoaded, renderHostEjs, VIEW_LIMIT, viewError, type SummarySource } from './composer.js';
import { activateCandidate, byId, candidatesOf, boundPersona, keepSignatures, keptBindings, signFloors, withBinding, characterVariables, checkSize, floorMessages, floorParts, harnesses, readLibrary, readStories,
  MODEL_OPTION, resources, storeCard, storyDefaults, THREAD_ID, writeJson, writerMetadata, withHidden,
  IMAGE_DEFAULTS, IMAGE_HARNESSES, normalizeImageSettings, type ImageTarget,
  type Card, type Candidate, type Draft, type Floor, type Harness, type Library, type Pending, type Persona, type Story, type WriterConfig,
  CONTEXT_LIMITS, SUMMARY_PROMPT_BYTES, UNKNOWN_TAG_MODES, STORY_DEFAULT_KEYS, type NewStoryDefaults,
  BACKGROUND_DEFAULTS, BACKGROUND_TIER_DEFAULT, EXTERNAL_API, GEMINI_APP, THREAD_HARNESSES, isThreadHarness, type ThreadHarness } from './store.js';
import { armRequest, axFailure, GEMINI_FILES, GEMINI_MESSAGE_RESERVE, GEMINI_REQUEST, GeminiApp, geminiEnded, geminiMessage,
  geminiOutcome, geminiTitle, newNonce, SENT_STAGES, type GeminiUsageEvent } from './gemini.js';
import { applyMessageOp, chatParts, chatVariablesFrom, generationTask, helperAccessOf, imageHostsOf, loreEntryFrom, messageRefs,
  plainVariables, presetPromptFrom, protectedChat, storeLibraryVariables, type ChatPart, type MessageOp } from './helper-host.js';
import { areManagedRolesInstalled, DEFAULT_DIRECTOR, DIRECTOR_SETUP, ensureManagedRoles, listWriterRoles,
  dispatchRoleInstructions, readRoleInstructions, ROLE_SLUG, SUBAGENT_TIERS } from './roles.js';

export const HOST_VERSION = '0.16.0';
function hostVersions() {
  try {
    const { version } = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
    if (typeof version === 'string' && version.trim()) return { runtime: HOST_VERSION, manifest: version.trim() };
  } catch { /* Some Host loaders do not expose a file URL for the manifest. */ }
  return { runtime: HOST_VERSION };
}

export const SETUP = '酒馆专用会话，请仅回复「就绪」，不要调用工具。';
type Reply = {
  threads?: { threadId: string; harnessId: string; title: string; status?: string; turnId?: string }[];
  threadId?: string; harnessId?: string; turnId?: string; status?: string;
  turn?: { turnId: string; status: string }; result?: { availability: string; text?: string };
  totalTurns?: number; turns?: {messages: {role:string; text:string}[]}[];
  cancelled?: boolean; pendingQuestions?: unknown[]; harnesses?: string[];
  inspection?: {status?: string; catalog?: unknown; models?: unknown}; catalog?: unknown;
};
export type Runner = (args: string[], input?: string, timeoutMs?: number) => Promise<Reply>;
const macCli = '/Applications/codexhost.app/Contents/MacOS/codexhost';
const RPC_BUDGET_MS = 8_000;
/** What the optional model lookup must leave of a poll's budget for the commit that follows it. */
const COMMIT_RESERVE_MS = 1_500;

// Host 0.47.1 kills the backend after 10 s. Share one deadline across all CLI calls in an RPC.
function rpcRunner(run: Runner) {
  const deadline = performance.now() + RPC_BUDGET_MS;
  return async (args: string[], input?: string): Promise<Reply> => {
    const remaining = Math.floor(deadline - performance.now());
    const timeout = new Error('CodexHost 操作超时，请检查会话。');
    if (remaining <= 0) throw timeout;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeout), remaining);
    });
    try {
      const reply = await Promise.race([run(args, input, remaining), expired]);
      if (performance.now() >= deadline) throw timeout;
      return reply;
    } finally {
      clearTimeout(timer);
    }
  };
}

export function cli(executable = process.env.CODEXHOST_CLI_PATH || (existsSync(macCli) ? macCli : 'codexhost')): Runner {
  return (args, input, timeoutMs = RPC_BUDGET_MS) => new Promise((resolve, reject) => {
    if (timeoutMs <= 0) return reject(new Error('CodexHost 操作超时，请检查会话。'));
    const child = execFile(executable, [...args, '--format', 'json'],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding:'utf8' }, (err, stdout, stderr) => {
        if (err) {
          let code = 'CLI';
          try {
            const name = JSON.parse(stderr).error.code;
            if (typeof name === 'string' && /^[A-Z_]{2,48}$/.test(name)) code = name;
          } catch { /* Never expose command arguments or stderr to the page. */ }
          switch (code) {
            case 'THREAD_BUSY': return reject(new Error('写作会话正忙，请稍候或在原会话确认上一轮已结束。'));
            case 'THREAD_NOT_FOUND':
            case 'NOT_FOUND': return reject(new Error('找不到该写作会话，请核对链接或重新绑定。'));
            case 'RUNTIME_UNREACHABLE': return reject(new Error('无法连接本机 CodexHost 服务，请确认 CodexHost 正在运行。'));
          }
          return reject(new Error('CodexHost 连接失败（' + code + '），请检查本机服务和会话。'));
        }
        try { resolve(JSON.parse(stdout)); }
        catch { reject(new Error('CodexHost 返回了无效数据。')); }
      });
    child.stdin?.on('error', () => reject(new Error('CodexHost 未能接收输入。')));
    child.stdin?.end(input);
  });
}

type Revision = Pick<Story, 'id' | 'revision'>;
type Dispatch = Revision & WriterConfig & Partial<Pick<Story,
  'dispatchMode' | 'directorMode' | 'subagentTier' | 'writerRole'>> & { harness: string; thread?: string; input?: string;
  /** The final request as a Tavern Helper request hook left it, role-tagged; only with that switch on. */
  promptParts?: unknown };
type DirectorSetup = WriterConfig & {
  mode: 'create' | 'recover' | 'bind' | 'clear' | 'installRoles';
  thread?: string; harness?: string; launchId?: string; previousThread?: string;
};
type Selection = Dispatch & { input: string };
type AddonConfig = { [K in 'sensitiveFilterConfig' | 'promptPaddingConfig' | 'tableDbConfig' |
  'plotPlannerConfig' | 'analyzerSettings']?: Partial<Story[K]> };
type Configuration = Revision & AddonConfig & Partial<Pick<Story,
  'dispatchMode' | 'directorMode' | 'subagentTier' | 'writerRole' | 'writerModels' |
  'memoryLongTermMode' | 'memoryEnabled' | 'recentFullFloors' | 'playthroughName' | 'preferredHarness' |
  'presetId' | 'lorebookIds' | 'embeddedLorebookEnabled' | 'personaId' | 'player' |
  'authorsNote' | 'authorsNoteEnabled' | 'authorsNoteDepth' | 'authorsNoteRole' | 'authorsNoteInterval' |
  'greetingIndex' | 'ejsEnabled' | 'richDisplayEnabled' | 'imageHosts' |
  'backgroundExecutor' | 'richBridgeEnabled' | 'helperAccess' |
  'historyFloors' | 'summaryFloors' | 'summaryLength' | 'summaryPrompt' | 'presetSummary' | 'layeredSummary' |
  'loreRecursion' | 'loreWholeWords' | 'unknownTagMode'>> & { plotGoalsConfig?: Partial<PlotGoalsConfig> };
type Create = { json?: string; png?: string; player?: string; personaId?: string };
type Import = { json: string; name?: string };
type Ref = { id: string };

const IPC_LIMIT = 2 * 1024 * 1024;
const REPLY_LIMIT = 256 * 1024;
const NO_SUBAGENT_OUTPUT = '原生子代理未产出正文文件，未写入。请打开导演会话查看或放弃本轮。';
/** How long a sent Gemini Task may take before the reader stops waiting quietly. */
const GEMINI_WAIT_MS = 20 * 60 * 1000;
/** Gemini usually hands in within a minute; only after this does a sync look at the Task itself. */
const GEMINI_CHECK_AFTER_MS = 45_000;
const DRAFT_BLOCKED = '当前有待处理草稿，请先提交或放弃。';
const TRANSFER_LIMIT = 1.5 * 1024 * 1024;
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Only omit optional decorations from reader floors, never same-named user data.
const decoratedFloors = new WeakSet<object>();
function checkedResponse<T>(value: T): T {
  let json = JSON.stringify(value);
  if (Buffer.byteLength(json) >= IPC_LIMIT) {
    json = JSON.stringify(value, function (key, item) {
      if ((key === 'inputDisplayText' || key === 'inputSegments') && decoratedFloors.has(this)) return;
      return item;
    });
  }
  if (Buffer.byteLength(json) >= IPC_LIMIT) throw Error('响应过大，超过 2 MiB 通信限制，请精简内容。');
  // Strip any stray undefined own properties so CodexHost's strict JSON IPC check never rejects.
  return JSON.parse(json) as T;
}

function inRange(value: number, min: number, max: number, label: string) {
  if (!Number.isInteger(value) || value < min || value > max) throw Error(label + '无效。');
  return value;
}

function playthroughName(value: string) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || [...name].length > 64) throw Error('周目名不能为空或超过 64 字。');
  return name;
}

// "<name> 副本", numbered until the card has no such run. A long name is cut between characters as read,
// so an emoji built from several code points stays whole.
function copyName(original: string, used: Set<string>) {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' 副本' : ' 副本 ' + n;
    let base = '', length = suffix.length;
    for (const { segment } of new Intl.Segmenter().segment(original)) {
      length += [...segment].length;
      if (length > 64) break;
      base += segment;
    }
    const name = (base.trimEnd() + suffix).trim();
    if (!used.has(name)) return name;
  }
}

function editedText(value: string, kib: number, label: string) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || Buffer.byteLength(text) > kib * 1024) throw Error(`${label}不能为空或超过 ${kib} KiB。`);
  return text;
}

function checkedState(state: Story['initState']) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw Error('状态必须是普通对象。');
  function validate(value: unknown) {
    if (typeof value === 'function') throw Error('状态必须是 JSON 数据。');
    if (!value || typeof value !== 'object') return;
    const proto = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) throw Error('状态必须是普通对象。');
    for (const [key, child] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) throw Error('状态含有不安全的键。');
      validate(child);
    }
  }
  validate(state);
  const json = JSON.stringify(state);
  if (Buffer.byteLength(json) > 128 * 1024) throw Error('状态超过 128 KiB。');
  return JSON.parse(json) as Story['initState'];
}

function flag(value: boolean) {
  if (typeof value !== 'boolean') throw Error('开关值无效。');
  return value;
}

function mergedSettings<T extends object>(current: T, patch: Partial<T>, resolve?: (value: T) => T): T {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('记忆设置无效。');
  const next = { ...current, ...patch };
  const normalized = resolve ? resolve(next) : next;
  for (const key of Object.keys(patch) as Array<keyof T>) {
    const value = patch[key];
    if (!Object.hasOwn(current, key) || typeof value !== typeof current[key] ||
        (typeof value === 'number' && value !== normalized[key]) ||
        (typeof value === 'string' && Buffer.byteLength(value) >
          (key === 'customTemplateJson' ? 768 * 1024 : key === 'customPrompt' ? 32 * 1024 : 512)))
      throw Error('记忆设置无效。');
  }
  return normalized;
}

function playerName(value: string) {
  const name = value.trim();
  if (!name || [...name].length > 64) throw Error('称呼不能为空或超过 64 字。');
  return name;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function modelsFor(reply: Reply) {
  const catalog = reply.inspection?.catalog ?? reply.catalog;
  const rows = record(catalog).models ?? reply.inspection?.models ?? catalog;
  if (!Array.isArray(rows)) return [];
  const string = (v: unknown) => typeof v === 'string' ? v.trim() : '';
  return rows.flatMap(row => {
    const m = record(row);
    const id = string(record(m.ref).id) || string(m.id) || string(m.modelId) || string(m.ref) || string(row);
    if (!id) return [];
    const label = string(m.label) || string(m.resolvedModelLabel) || string(m.name) || id;
    const options = m.supportedThinkingOptionIds ?? m.thinkingOptions ?? m.supportedThinkingOptions;
    const thinkingOptions = Array.isArray(options)
      ? options.map(o => string(o) || string(record(o).id)).filter(Boolean) : [];
    return [{ id, label, thinkingOptions }];
  });
}

/** Any engine a floor can be written by, Gemini App included. */
function target(h: string): Harness {
  const match = harnesses.find(item=>item===h);
  if (!match) throw Error('不支持此后端。');
  return match;
}
/** An engine with CodexHost threads: directors, bindings, models and delegated work. */
function threadTarget(h: string): ThreadHarness {
  if (h === GEMINI_APP) throw Error('Gemini App 只能写正文，不能用作导演、绑定会话或设置模型。');
  if (h === EXTERNAL_API) throw Error('外部 API 只能写正文，不能用作导演或绑定会话。');
  if (!isThreadHarness(h)) throw Error('不支持此后端。');
  return h;
}
function localThreadId(raw?: string): string {
  const ref = typeof raw === 'string' ? raw.trim() : '';
  const id = ref.startsWith('thread://')
    ? /^thread:\/\/([^/?#]+)(?:\?hostId=local)?$/.exec(ref)?.[1]
    : ref.replace(/^codex:\/\/threads\//, '');
  if (!id || !THREAD_ID.test(id)) throw Error('请输入本机线程 ID 或链接。');
  return id;
}
function option(value: string | undefined, label: string) {
  if (value !== undefined && (typeof value !== 'string' || !MODEL_OPTION.test(value))) throw Error(label + '无效。');
  return value;
}
function writerConfig(config: WriterConfig): WriterConfig {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('模型配置无效。');
  const model = option(config.model, '模型'), thinking = option(config.thinking, '思考档位');
  return { ...(model && { model }), ...(thinking && { thinking }) };
}
// The built-in writer role asks for its own summary, so when the table or the preset asks instead,
// Host writes the role into the task itself, without that request.
const inlinesRole = (writerRole: string, source: SummarySource) =>
  writerRole === 'story-writer' && (source === 'table' || source === 'preset');

function writerSlug(value: string) {
  if (typeof value !== 'string' || !ROLE_SLUG.test(value)) throw Error('写手角色无效。');
  return value;
}
function dispatchMode(value: Story['dispatchMode']) {
  if (value !== 'director' && value !== 'direct') throw Error('派发模式无效。');
  return value;
}
function directorMode(value: Story['directorMode']) {
  if (value !== 'thread' && value !== 'subagent') throw Error('导演执行模式无效。');
  return value;
}
function subagentTier(value: Story['subagentTier']) {
  if (!SUBAGENT_TIERS.includes(value)) throw Error('子代理档位无效。');
  return value;
}
function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw Error('工作目录无效。');
  chmodSync(path, 0o700);
}
type Directed = Pending | BackgroundJob;
type BackgroundMeta = Pick<BackgroundJob, 'targetOrdinal' | 'sheetUids' | 'inputHash' | 'loreIndexDigest' | 'taskId' | 'presetId' |
  'imageTarget' | 'imageBase' | 'helperRequest' | 'helperClaimHash' | 'goalsPrefix'>;
// An image job skips the analyzer's role and model and is delegated to the chosen image harness.
type Delegate = { harness: Harness; model?: string; thinking?: string };
// More than one only if the director ran the dispatch command twice: the first is read, a stop tries them all.
function listedWriters(req: Directed, list: Reply) {
  return list.threads?.filter(t => t.title === req.writerTaskName && t.harnessId === req.harness &&
    typeof t.threadId === 'string' && THREAD_ID.test(t.threadId) && t.threadId !== req.directorThread) ?? [];
}
const listedWriter = (req: Directed, list: Reply) => listedWriters(req, list)[0];

function dispatchedWriter(req: Directed, list: Reply, director: Reply) {
  const child = listedWriter(req, list);
  if (child) return { writerThread: child.threadId, writerTurnId: child.turnId };
  const receipt = /^\[TAVERN_DISPATCHED\][ \t]+turnKey=(\S+)[ \t]+writerThread=(\S+)(?:[ \t]+writerTurn=(\S+))?[ \t]*$/m
    .exec(director.result?.text ?? '');
  if (!receipt || receipt[1] !== req.key || !THREAD_ID.test(receipt[2]) || receipt[2] === req.directorThread ||
      (receipt[3] && !THREAD_ID.test(receipt[3]))) return;
  return { writerThread: receipt[2], writerTurnId: receipt[3] };
}

function directorId(req: Directed) {
  const thread = req.directorThread;
  if (!thread || ('thread' in req && thread !== req.thread) || !THREAD_ID.test(thread)) throw Error('导演线程无效。');
  return thread;
}

function listChildren(req: Directed, run: Runner) {
  return run(['thread', 'list', '--parent', directorId(req), '--limit', '10']);
}
type WriterCommand = WriterConfig & { key: string; harness: Harness; role: string; taskName: string; cwd: string;
  taskFile: string };
// Spelled out in every dispatch, so a director that read an older role file runs the same command. The two
// CODEXHOST variables stay literal for its shell; the paths were checked by prepareHandoff.
function delegateCommand(c: WriterCommand, watch: boolean) {
  if (!ROLE_SLUG.test(c.role) || [c.model, c.thinking].some(v => v && !MODEL_OPTION.test(v)))
    throw Error('写手角色或模型配置无效。');
  // 'none' and 'default' mean no option, as the dispatch line has always had them.
  const option = (name: string, value?: string) => value && value !== 'default' ? ` --${name} "${value}"` : '';
  return `"$CODEXHOST_CLI_PATH" delegate start --harness "${c.harness}"` +
    option('role', c.role === 'none' ? undefined : c.role) + option('model', c.model) + option('thinking', c.thinking) +
    ` --task-name "${c.taskName}" --cwd "${c.cwd}" --parent-thread "$CODEXHOST_THREAD_ID"` +
    ` --watch ${watch} --task-file "${c.taskFile}" --request-id "${c.key}"`;
}
const RUN_ONCE = '只执行一次下面这条命令，原样照抄，失败也不重试：';

// A model or level as a session list reports it, without the backend prefix a catalog id may carry.
function reportedOption(value: unknown, harness: string) {
  if (typeof value !== 'string') return;
  const id = value.startsWith(harness + '/') ? value.slice(harness.length + 1) : value;
  return MODEL_OPTION.test(id) ? id : undefined;
}
function check(reply:Reply, harness:Harness, thread:string) {
  if (reply.harnessId !== harness || reply.threadId !== thread) throw Error('线程或后端不匹配。');
}
function narrative(raw: string) {
  const { summary, strippedText, matchedTag } = extractMemorySummary(raw);
  const text = (matchedTag !== 'memory_summary' && /<memory_summary\b/i.test(raw)
    ? stripMemorySummaryTags(raw) : strippedText).trim();
  if (!text) throw new FloorError('正文为空，未写入。');
  return { text, memorySummary: summary || undefined };
}

function stripUpdates(text: string) {
  return text.replace(/<update(?:variable)?\b[\s\S]*?(?:<\/update(?:variable)?>|$)/gi, '')
    .replace(/<\/update(?:variable)?>/gi, '').trim();
}

class FloorError extends Error {
  constructor(message = '状态更新格式或路径有误，未写入。请修正更新或仅保留正文。', readonly protectedPath = false) {
    super(message);
  }
}

type Turn = Omit<Draft, 'dispatchKind' | 'mode' | 'rawText' | 'proseText' | 'reason'> & { startedAt?: number };

const UPDATE_TAG = /<\/?update(?:variable)?\b/gi;
const LODASH_CALL = /_\.(?:set|add|unset|assign|insert|remove)\s*\(/g;
const UNSAFE_PATH = /__proto__|constructor|prototype/;
const READONLY_PATH = /(?:^|[/.[\]'"])_/;

// A block that runs no command may hold only tagged commentary, such as MVU's <Analysis> on a turn
// where nothing changed, or an empty patch. Loose text there is a malformed update.
function commentaryOnly(body: string) {
  return /^(?:\[\s*\])?$/.test(body.replace(/<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi, '').trim());
}

// The output contract asks for one <update> holding a JSON Patch array, checked op by op. Cards written
// for MVU use <UpdateVariable> and lodash calls (_.set and friends) instead; the shared engine runs
// those. Either way every command must apply, so a malformed or unsafe one never vanishes silently:
// the reply becomes a draft.
function parseFloor(baseState: Story['initState'], turn: Turn, text: string,
  names: { userName: string; charName: string }): Floor {
  const blocks = findMvuBlocks(text);
  if ((text.match(UPDATE_TAG)?.length ?? 0) !== blocks.length * 2) throw new FloorError();
  const bodies = blocks.map(b => text.slice(b.bodyStart, b.bodyEnd));
  let patch: unknown;
  if (blocks.length === 1 && /^<update\b/i.test(text.slice(blocks[0].start)) && bodies[0].trim().startsWith('[')) {
    try { patch = JSON.parse(bodies[0]); } catch { throw new FloorError(); }
    if (!Array.isArray(patch) || patch.some(op=>!op || !['add','replace','remove'].includes(op.op) ||
      typeof op.path!=='string' || !op.path.startsWith('/') || UNSAFE_PATH.test(op.path) ||
      (op.op !== 'remove' && !Object.hasOwn(op,'value')))) throw new FloorError();
  }
  if (!patch) blocks.forEach((b, i) => {
    let found = 0;
    applyMvuUpdates({}, text.slice(b.start, b.end), { onCommand: () => found++ });
    if (!found && !commentaryOnly(bodies[i])) throw new FloorError();
  });
  let commands = 0, calls = 0, unsafe = false;
  const update = applyMvuUpdates(baseState, text, { ...names, onCommand: ({ type, args, full_match }) => {
    commands++;
    if (full_match.startsWith('_.')) calls++;
    // The path, and for a keyed insert the key, may name an object's prototype.
    if ([args[0], type === 'insert' && args.length >= 3 ? args[1] : ''].some(arg => UNSAFE_PATH.test(String(arg))))
      unsafe = true;
  } });
  if (update.rejectedPaths.some(path => READONLY_PATH.test(path)))
    throw new FloorError('状态更新包含只读路径，未写入。请移除该操作或仅保留正文。', true);
  const expected = Array.isArray(patch) ? patch.length : commands;
  const written = bodies.reduce((n, body) => n + (body.match(LODASH_CALL)?.length ?? 0), 0);
  if (update.appliedCount !== expected || update.rejectedPaths.length || unsafe || (!patch && calls !== written))
    throw new FloorError();
  if (jsonBytes(update.statData) + Buffer.byteLength(text) > REPLY_LIMIT)
    throw new FloorError('结果过大，未写入。请精简正文或状态更新。');
  return { ...turn, ...narrative(update.cleanedText), state: update.statData };
}

function completedFloors(s: Story, mode: Draft['mode'], turn: Turn, text: string, ignoreUpdate = false) {
  const floors = s.floors.slice();
  const previous = mode === 'regenerate' ? floors.pop() : undefined;
  const baseState = floors.at(-1)?.state ?? s.initState;
  const floor = ignoreUpdate
    ? { ...turn, ...narrative(stripUpdates(text)), state: baseState }
    : parseFloor(baseState, turn, text, { userName: turn.player ?? s.player, charName: s.card.name });
  if (previous) {
    const candidates = [...candidatesOf(previous), ...candidatesOf(floor)];
    // A reroll answers the same action, which stays signed as it was.
    floors.push(activateCandidate({ ...floor, ...(previous.player && { player: previous.player }),
      replyGroup: previous.replyGroup ?? previous.key }, candidates, candidates.length - 1));
  } else {
    floors.push(floor);
  }
  return floors;
}

type Preset = Library['presets'][number];
type Lorebook = Library['lorebooks'][number];

function presetSummary({ id, name, prompts }: Preset) {
  return { id, name, promptCount: prompts.length, enabledCount: prompts.filter(p => p.enabled && !p.unused).length };
}

function presetDetail({ id, name, prompts }: Preset) {
  return { id, name, prompts: prompts.map(p => ({
    identifier: p.identifier, name: p.name, role: p.role, enabled: p.enabled && !p.unused,
    marker: p.marker, injectionPosition: p.injectionPosition, injectionDepth: p.injectionDepth,
    isSectionHeader: p.isSectionHeader, content: p.content, injectionOrder: p.injectionOrder,
  })) };
}

function lorebookSummary({ id, name, entries }: Lorebook) {
  return { id, name, entryCount: entries.length };
}

function lorebookDetail({ id, name, entries }: Lorebook) {
  return { id, name, entries: entries.map(editors.entryDetail) };
}

function embeddedBook(s: Story): Lorebook {
  return s.card.embeddedLorebook ?? parseLorebookJson({}, s.card.name + ' - 内置世界书', 'embedded');
}

function regexDetail(r: Library['regexScripts'][number]) {
  const { id, scriptName, findRegex, replaceString, disabled, placement, minDepth = null, maxDepth = null,
    markdownOnly = false, promptOnly = false, substituteRegex = 0, trimStrings = [] } = r;
  return { id, scriptName, findRegex, replaceString, disabled, placement, minDepth, maxDepth,
    markdownOnly, promptOnly, substituteRegex, trimStrings };
}

const helperInput = z.object({
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1).refine(name => [...name].length <= 120),
  content: z.string().refine(text => Buffer.byteLength(text) <= 512 * 1024),
  info: z.string().refine(text => Buffer.byteLength(text) <= 2048).optional(),
  enabled: z.boolean().optional(),
}).strict();

function helperSummary({ id, name, enabled, info, content }: TavernHelperScript) {
  return { id: id!, name, enabled, info: info ?? '', bytes: Buffer.byteLength(content) };
}

const bridged = (s: Story) => s.richDisplayEnabled && s.richBridgeEnabled;

type SnapshotWrite = { baseline?: unknown };
function checkBaseline(p: SnapshotWrite, current: string) {
  if (p.baseline !== current) throw Error('资源已变更或缺少读取基线，请重新加载助手并重读后再保存。');
}
const bookVersion = (book: Lorebook, owner = '') => helperDigest([owner, book]);
const variableVersion = (scope: string, id: string, value: unknown) => helperDigest([scope, id, value]);
const regexVersion = (owner: string, rules: unknown) => helperDigest([owner, rules ?? []]);
const presetVars = (preset: Preset) => (preset.extensions?.tavern_helper as { variables?: unknown })?.variables ?? {};
function presetVersions(preset: Preset) {
  return {
    body: helperDigest([preset.id, preset.name, preset.prompts, preset.samplingMeta, preset.tavernHelperScripts]),
    variables: helperDigest([preset.id, presetVars(preset)]),
    regex: regexVersion(preset.id, preset.regexScripts),
  };
}

// Only the reader may request this projection. No library, binding, provider or task objects.
function helperPackage(s: Story, data: Library, preset: Preset | null, expanded: boolean) {
  const { card } = s;
  const scripts = withHelperScriptIds((['global', 'preset', 'card'] as const).flatMap(source => {
    const items = source === 'global' ? data.helperScripts : source === 'preset'
      ? preset?.tavernHelperScripts : card.tavernHelperScripts;
    return (items ?? []).filter(item => item.enabled === true).map(({ id, name, content, info, button, data }) =>
      ({ source, id, name, content, info, button, data }));
  }));
  // A script's own saved variables, as the scopes Tavern Helper reads them. Not a resource grant:
  // they are what these scripts wrote, and other cards' scopes stay out.
  const store = data.helperVariables ?? {};
  const refs = messageRefs(s);
  const message: Record<number, Record<string, unknown>> = {};
  for (const ref of refs) if (s.helperMessageVars?.[ref.key]) message[ref.id] = s.helperMessageVars[ref.key];
  const variables = { global: store.global ?? {}, character: characterVariables(s, data),
    script: Object.fromEntries(scripts.flatMap(item => store.script?.[item.id] ? [[item.id, store.script[item.id]]] : [])),
    extension: store.extension ?? {}, message, jsonKeys: s.helperJsonKeys ?? [] };
  if (!expanded) return { scripts, variables };
  const { books, persona, globalRegex } = resources(s, data);
  const embedded = s.embeddedLorebookEnabled && card.embeddedLorebook;
  const { description, personality, scenario, firstMessage, alternateGreetings, messageExample, tags } = card;
  return { scripts, variables, persona, character: { description, personality, scenario, firstMessage, alternateGreetings, messageExample, tags },
    preset: preset && { name: preset.name, prompts: preset.prompts, settings: preset.samplingMeta,
      extensions: preset.extensions?.SPreset ? { SPreset: preset.extensions.SPreset } : {},
      variables: (preset.extensions?.tavern_helper as { variables?: unknown })?.variables },
    regex: { global: globalRegex, preset: preset?.regexScripts ?? [], character: card.regexScripts ?? [] },
    primary: embedded ? embedded.name : null,
    lore: { chat: data.lorebooks.find(b => b.id === s.helperChatLorebookId)?.name ?? null,
      global: (data.globalLorebookIds ?? []).flatMap(id => data.lorebooks.filter(b => b.id === id).map(b => b.name)),
      all: data.lorebooks.map(b => b.name), recursive: s.loreRecursion, wholeWords: s.loreWholeWords },
    // Other personas' descriptions are the player's own notes: only the story's persona carries one.
    personas: data.personas.map(({ id, name, description }) => ({ id, name, ...(id === s.personaId && { description }),
      isDefault: id === data.activePersonaId })),
    presetNames: data.presets.map(x => x.name),
    scriptTrees: { global: withHelperScriptIds(data.helperScripts), preset: withHelperScriptIds(preset?.tavernHelperScripts ?? []),
      character: withHelperScriptIds(card.tavernHelperScripts ?? []) },
    books: [...(embedded ? [embedded] : []), ...books].map(({ name, entries }) => ({
      name, entries: entries.map(({ nativeFields, ...entry }) => entry),
    })) };
}

const helperDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function helperView(s: Story, data: Library, preset: Preset | null) {
  const global = data.helperScripts, presetScripts = preset?.tavernHelperScripts ?? [], card = s.card.tavernHelperScripts ?? [];
  const { scripts: active, variables } = helperPackage(s, data, preset, false);
  const summary = {
    helperScriptSummary: { globalCount: global.length, presetCount: presetScripts.length, cardCount: card.length, enabledCount: active.length },
    cardHelperScripts: card.map(helperSummary),
  };
  if (!s.richDisplayEnabled || !s.richBridgeEnabled) return summary;
  // Count escaped JSON after resolving ID collisions. Never send a partially cut script.
  const activeHelperScripts = [];
  // Cards can read their own defaults on the first line of a widget, before helper.chunk
  // arrives. Reserve space in the existing inline budget, only for bridged stories.
  const helperCharacter = (s.card.tavernHelperVariables || data.helperVariables?.character?.[s.cardId]) &&
    { value: variables.character, version: variableVersion('character', s.cardId, variables.character) };
  let budget = 256 * 1024 - 2 - (helperCharacter ? jsonBytes(helperCharacter) + 20 : 0);
  for (const { id, name, source, content } of active) {
    const item = { id, name, source, content };
    const bytes = jsonBytes(item) + (activeHelperScripts.length ? 1 : 0);
    if (bytes > budget) continue;
    activeHelperScripts.push(item);
    budget -= bytes;
  }
  return { ...summary, activeHelperScripts, ...(helperCharacter && { helperCharacter }), helperKey: helperDigest(active), helperAccess: helperAccessOf(s.helperAccess),
    ...(s.helperJsonKeys?.length && { helperJsonKeys: s.helperJsonKeys }),
    helperMessageKey: Object.keys(variables.message).length ? helperDigest(variables.message) : null,
    helperMessageCount: s.floors.reduce((n, f) => n + floorMessages(f), 1),
    helperPresetName: preset?.name ?? '' };
}

function retainedMessageVars(s: Story, floors: Floor[], refs = messageRefs({ floors })) {
  const keys = new Set(refs.map(r => r.key));
  return Object.fromEntries(Object.entries(s.helperMessageVars ?? {}).filter(([key]) => keys.has(key)));
}

export class Studio {
  private readonly replacements = new Map<string, Replacement>();
  private readonly file: string;
  private stories: Story[];
  private readonly libraryFile: string;
  private data: Library;
  private readonly warnings: string[] = [];
  private readonly activeStops = new Set<string>();
  /** "<key>:<event>" already in Gemini's usage count: a failed sync is read again on every retry. */
  private readonly geminiCounted = new Set<string>();
  readonly downloads = new editors.Downloads();
  readonly images: ImageStore;
  private readonly inboxDir: string;
  private readonly workspaceDir: string;
  private readonly handoffDir: string;
  private readonly externalRuns = new ExternalRuns();
  /** Finished helper generations, until the reader collects them. Never written to disk. */
  private readonly helperResults = new Map<string, { id: string; request: string; text: string; claimHash?: string }>();
  /** One model lookup per turn, shared by concurrent polls and by a retried commit. */
  private readonly modelLookups = new Map<string, Promise<Partial<Pending> | undefined>>();
  /** v0.11: the Gemini App writer's bridge, MCP config and AX helper. */
  readonly gemini: GeminiApp;
  constructor(private readonly dir: string, private run: Runner = cli(), private codexhostDir?: string,
    private proxy: ProxyFn = proxyChatApi, gemini?: GeminiApp) {
    mkdirSync(dir,{recursive:true});
    this.workspaceDir = resolve(dir, 'workspace');
    this.handoffDir = resolve(dir, 'handoff');
    this.gemini = gemini ?? new GeminiApp(dir, this.handoffDir);
    this.images = new ImageStore(join(dir, 'images'));
    // Inside the workspace a delegated image agent works in, so its sandbox lets it write there.
    this.inboxDir = join(this.workspaceDir, 'images-inbox');
    this.file=join(dir,'stories-v1.json');
    this.libraryFile = join(dir, 'library-v1.json');
    this.stories = readStories(this.file, this.warnings);
    this.data = readLibrary(this.libraryFile, this.warnings);
    const cards = new Set(this.stories.map(s => s.cardId));
    this.data.favoriteCardIds = this.data.favoriteCardIds?.filter(id => cards.has(id));
    const bound = keptBindings(this.data.cardPersonas, card => cards.has(card));
    if (bound) this.data.cardPersonas = bound;
    else delete this.data.cardPersonas;
    const character = this.data.helperVariables?.character;
    if (character) for (const id of Object.keys(character)) if (!cards.has(id)) delete character[id];
    // A recovered library may no longer contain resources referenced by intact stories.
    const presets = new Set(this.data.presets.map(p => p.id));
    const books = new Set(this.data.lorebooks.map(b => b.id));
    const personas = new Set(this.data.personas.map(p => p.id));
    for (const s of this.stories) {
      if (s.presetId !== null && !presets.has(s.presetId)) s.presetId = null;
      if (s.personaId !== null && !personas.has(s.personaId)) s.personaId = null;
      s.lorebookIds = (s.lorebookIds ?? []).filter(id => books.has(id));
      if (s.helperChatLorebookId && !s.lorebookIds.includes(s.helperChatLorebookId)) delete s.helperChatLorebookId;
    }
    this.collectImages();
  }
  // Images no story or persona refers to any more: a removed avatar, a rolled-back floor, a deleted story.
  private collectImages() {
    const used = new Set<string>();
    for (const persona of this.data.personas) if (persona.avatar) used.add(persona.avatar);
    for (const s of this.stories) {
      if (s.card.avatarImage) used.add(s.card.avatarImage);
      for (const f of s.floors) for (const c of candidatesOf(f)) if (c.image) used.add(c.image);
    }
    this.images.collect(used);
  }
  // Every playthrough of a card shows the same avatar. Only `base` changes revision: it is the
  // story the request named; its siblings keep theirs, so their open turns are not disturbed.
  private saveCardAvatar(base: Story, avatar: string | undefined) {
    const withAvatar = (card: Card): Card => {
      const { avatarImage: _, ...rest } = card;
      return avatar ? { ...rest, avatarImage: avatar } : rest;
    };
    const story = { ...base, card: withAvatar(base.card) };
    const next = [story, ...this.stories.filter(x => x.id !== base.id)
      .map(x => x.cardId === base.cardId ? { ...x, card: withAvatar(x.card) } : x)];
    writeJson(this.file, next);
    this.stories = next;
    this.pruneHelperTransfers();
    return story;
  }
  private savePersonaAvatar(personaId: string, avatar: string | undefined) {
    byId(this.data.personas, personaId, '人设');
    this.updateLibrary({ personas: this.data.personas.map(p => {
      if (p.id !== personaId) return p;
      const { avatar: _, ...rest } = p;
      return avatar ? { ...rest, avatar } : rest;
    }) });
  }
  private save(story: Story) {
    const next = [story, ...this.stories.filter(s => s.id !== story.id)];
    writeJson(this.file, next);
    this.stories = next;
    this.pruneHelperTransfers();
    return story;
  }
  list(stories = this.stories) {
    return stories.map(s => ({ id: s.id, cardId: s.cardId, name: s.card.name, playthroughName: s.playthroughName,
      count: s.floors.length, presetId: s.presetId, preferredHarness: s.preferredHarness }));
  }
  // The current playthrough supplies the displayed name. Other playthroughs can
  // have independently edited names and must remain searchable under those too.
  cardPage(p: { storyId?: string; query?: string; page?: number; favorites?: boolean } = {}) {
    if (typeof p.query !== 'undefined' && (typeof p.query !== 'string' || p.query.length > 256))
      throw Error('搜索词不能超过 256 个字符。');
    const groups = new Map<string, Story[]>();
    let activeId: string | undefined;
    for (const s of this.stories) {
      const group = groups.get(s.cardId) ?? [];
      if (s.id === p.storyId) {
        activeId = s.cardId;
        group.unshift(s);
      } else group.push(s);
      groups.set(s.cardId, group);
    }
    const favorites = new Set(this.data.favoriteCardIds);
    const entries = Array.from(groups, ([id, runs]) => {
      const { card } = runs[0];
      const tags = new Set<string>();
      for (const run of runs) {
        if (run.card.name !== card.name) tags.add(run.card.name);
        if (Array.isArray(run.card.tags)) for (const tag of run.card.tags) tags.add(tag);
      }
      return { id, name: card.name, importedAt: card.importedAt, tags: [...tags] };
    });
    const result = getCardLibraryPage(indexCardLibrary(entries, activeId), p.query ?? '',
      Number.isSafeInteger(p.page) ? p.page! : 0, p.favorites ? favorites : undefined);
    const cards = result.cards.map(({ id, name }) => {
      const { card, id: storyId } = groups.get(id)![0];
      return { id, name, storyId, active: id === activeId, favorite: favorites.has(id),
        avatar: card.avatarImage, cover: card.avatarImage && this.images.cover(card.avatarImage),
        scenario: (card.scenario ?? '').slice(0, 100),
        embedded: card.embeddedLorebook?.entries.length ?? 0 };
    });
    return { ...result, cards, total: groups.size, favoriteCount: favorites.size };
  }
  cacheCover({ imageId, data }: { imageId: string; data: string }) {
    if (!imageId || !this.stories.some(s => s.card.avatarImage === imageId)) return { saved: false };
    return { saved: this.images.saveCover(imageId, data) };
  }
  setCardFavorite({ id, favorite }: { id: string; favorite: boolean }) {
    if (typeof favorite !== 'boolean' || !this.stories.some(s => s.cardId === id))
      throw Error('请指定已有的角色卡和收藏状态。');
    const ids = new Set(this.data.favoriteCardIds);
    if (ids.has(id) !== favorite) {
      if (favorite) ids.add(id);
      else ids.delete(id);
      this.updateLibrary({ favoriteCardIds: [...ids] });
    }
    return { id, favorite };
  }
  presetList() { return { presets: this.data.presets.map(presetSummary) }; }
  lorebookList() {
    const global = new Set(this.data.globalLorebookIds ?? []);
    return { lorebooks: this.data.lorebooks.map(b => ({ ...lorebookSummary(b), ...(global.has(b.id) && { global: true }) })) };
  }
  /** The player's own switch for a global worldbook (one active in every story). */
  setGlobalLorebook({ id, global }: Ref & { global: unknown }) {
    this.getLorebook({ id });
    const ids = (this.data.globalLorebookIds ?? []).filter(x => x !== id);
    this.updateLibrary({ globalLorebookIds: global === true ? [...ids, id] : ids });
    return this.lorebookList();
  }
  personaList() {
    const { personas, activePersonaId, cardPersonas = {} } = this.data;
    return { personas, activePersonaId, cardPersonas };
  }
  regexList() {
    return { regexScripts: this.data.regexScripts.map(regexDetail) };
  }
  directorStatus() {
    return { director: this.data.director ?? null, rolesInstalled: areManagedRolesInstalled(this.codexhostDir),
      defaultConfig: this.directorDefault(), writerRoles: listWriterRoles(this.codexhostDir) };
  }
  // The config a new director starts from: the one set in 设定 → 新故事与模型, else the built-in one.
  private directorDefault(): { harness: Harness; model: string; thinking: string } {
    const d = this.data.directorDefault;
    if (!d) return { ...DEFAULT_DIRECTOR };
    const builtIn = d.harness === DEFAULT_DIRECTOR.harness;
    return { harness: d.harness, model: d.model ?? (builtIn ? DEFAULT_DIRECTOR.model : ''),
      thinking: d.thinking ?? (builtIn ? DEFAULT_DIRECTOR.thinking : '') };
  }
  // Defaults for new stories and for models a story has not chosen, all editable with no story open.
  saveDefaults(p: unknown) {
    const v = record(p);
    const changes: Partial<Library> = {};
    if (v.story !== undefined) {
      if (v.story === null) changes.newStoryDefaults = {};
      else {
        const patch = record(v.story);
        const unknown = Object.keys(patch).find(key => !(STORY_DEFAULT_KEYS as readonly string[]).includes(key));
        if (unknown) throw Error('这一项不能设为新故事默认值。');
        // The same checks as 本故事, run on a stand-in story that holds only the defaults.
        const base = { ...storyDefaults(), ...this.data.newStoryDefaults, revision: 0 } as unknown as Story;
        const next = this.configuredStory(base, patch as Configuration);
        const saved: Record<string, unknown> = { ...this.data.newStoryDefaults };
        for (const key of Object.keys(patch)) saved[key] = next[key as keyof Story];
        changes.newStoryDefaults = saved as NewStoryDefaults;
      }
    }
    // An empty string means "use the default", the same as leaving the field out.
    const picked = (raw: unknown) => {
      const r = record(raw);
      return writerConfig({ model: r.model === '' ? undefined : r.model, thinking: r.thinking === '' ? undefined : r.thinking } as WriterConfig);
    };
    if (v.writers !== undefined) {
      const writers = { ...this.data.writerDefaults };
      for (const [h, config] of Object.entries(record(v.writers))) {
        const key = threadTarget(h);
        const next = config === null ? {} : picked(config);
        if (next.model || next.thinking) writers[key] = next;
        else delete writers[key];
      }
      changes.writerDefaults = writers;
    }
    if (v.director !== undefined) {
      if (v.director === null) changes.directorDefault = undefined;
      else {
        const d = record(v.director);
        if (typeof d.harness !== 'string') throw Error('导演后端无效。');
        changes.directorDefault = { harness: threadTarget(d.harness), ...picked(d) };
      }
    }
    if (v.background !== undefined) {
      const background = { ...this.data.backgroundModels };
      for (const [h, config] of Object.entries(record(v.background))) {
        const key = threadTarget(h);
        const next = config === null ? {} : picked(config);
        if (next.model || next.thinking) background[key] = next;
        else delete background[key];
      }
      changes.backgroundModels = background;
    }
    if (v.backgroundTier !== undefined) {
      if (v.backgroundTier === null) changes.backgroundTier = undefined;
      else changes.backgroundTier = subagentTier(v.backgroundTier as Story['subagentTier']);
    }
    if (v.skipWriterNotice !== undefined) changes.skipWriterNotice = flag(v.skipWriterNotice as boolean) || undefined;
    this.updateLibrary(changes);
    return this.defaultsView();
  }
  private defaultsView() {
    const builtIn = storyDefaults();
    return { defaults: {
      story: Object.fromEntries(STORY_DEFAULT_KEYS.map(key => [key, this.data.newStoryDefaults[key] ?? builtIn[key]])),
      builtIn: Object.fromEntries(STORY_DEFAULT_KEYS.map(key => [key, builtIn[key]])),
      writers: this.data.writerDefaults, director: this.directorDefault(), builtInDirector: DEFAULT_DIRECTOR,
      background: this.data.backgroundModels, builtInBackground: BACKGROUND_DEFAULTS,
      backgroundTier: this.data.backgroundTier ?? BACKGROUND_TIER_DEFAULT, builtInBackgroundTier: BACKGROUND_TIER_DEFAULT,
      skipWriterNotice: !!this.data.skipWriterNotice,
    } };
  }
  // Background jobs: the model set in 通用设定, else the built-in one, else the director's own.
  private backgroundModel(harness: ThreadHarness, director: { model?: string; thinking?: string }) {
    const saved = this.data.backgroundModels[harness], builtIn = BACKGROUND_DEFAULTS[harness];
    return { model: saved?.model ?? builtIn?.model ?? director.model, thinking: saved?.thinking ?? builtIn?.thinking ?? director.thinking };
  }
  async setupDirector(p: DirectorSetup) {
    const run = rpcRunner(this.run);
    if (p.mode === 'clear') {
      this.updateLibrary({ director: undefined });
      return this.directorStatus();
    }
    if (!['installRoles', 'create', 'recover', 'bind'].includes(p.mode)) throw Error('导演设置模式无效。');
    const previous = this.data.director;
    if (p.launchId !== undefined && (typeof p.launchId !== 'string' || !/^[a-f0-9]{32}$/.test(p.launchId)))
      throw Error('导演启动编号无效。');
    const ref = p.launchId && 'urn:tavern-studio:director:' + p.launchId;
    if (p.mode === 'recover') {
      if (!ref) throw Error('缺少导演启动编号。');
      // The CLI may have started the thread even if its caller timed out. Never
      // guess from a title or recency, or overwrite another page's binding.
      if (previous?.thread !== p.previousThread) return this.directorStatus();
      const harness = threadTarget(p.harness ?? this.directorDefault().harness);
      const list = await run(['thread', 'list', '--ref', ref, '--limit', '10']);
      const matches = list.threads?.filter(t => t.title === '酒馆导演' && t.harnessId === harness &&
        (t.status === 'completed' || t.status === 'running')) ?? [];
      if (matches.length !== 1) return this.directorStatus();
      const thread = localThreadId(matches[0].threadId);
      const reply = await run(['thread', 'read', thread]);
      check(reply, harness, thread);
      if (this.data.director === previous && (reply.status === 'completed' || reply.status === 'running')) {
        this.updateLibrary({ director: { thread, harness, ...writerConfig(p), createdAt: Date.now() } });
      }
      return this.directorStatus();
    }
    ensureManagedRoles(this.codexhostDir);
    if (p.mode === 'installRoles') return this.directorStatus();
    const config = writerConfig(p);
    if (p.mode === 'create') {
      privateDir(this.workspaceDir);
      const fallback = this.directorDefault();
      const harness = threadTarget(p.harness ?? fallback.harness);
      if (harness === fallback.harness) {
        if (fallback.model) config.model ??= fallback.model;
        if (fallback.thinking) config.thinking ??= fallback.thinking;
      }
      if (harness === 'antigravity') {
        config.model ??= DEFAULT_DIRECTOR.model;
        config.thinking ??= DEFAULT_DIRECTOR.thinking;
      }
      const { model, thinking } = config;
      const reply = await run(['delegate', 'start', '--role', 'story-director', '--harness', harness,
        ...(model ? ['--model', model] : []), ...(thinking ? ['--thinking', thinking] : []),
        '--task-name', '酒馆导演', '--cwd', this.workspaceDir, ...(ref ? ['--ref', ref] : []),
        '--watch', 'false', '--task', DIRECTOR_SETUP]);
      const thread = localThreadId(reply.threadId);
      check(reply, harness, thread);
      if (this.data.director !== previous) return this.directorStatus();
      this.updateLibrary({ director: { thread, harness, ...config, createdAt: Date.now() } });
    } else {
      const thread = localThreadId(p.thread);
      const reply = await run(['thread', 'read', thread]);
      const harness = threadTarget(p.harness ?? reply.harnessId ?? '');
      check(reply, harness, thread);
      this.updateLibrary({ director: { thread, harness, ...config, createdAt: Date.now() } });
    }
    return this.directorStatus();
  }
  getExternalApi() {
    const key = readApiKey(this.dir);
    return { settings: this.data.externalApi, hasApiKey: !!key, apiKeyMask: maskApiKey(key) };
  }
  saveExternalApi(p: { settings?: Partial<Library['externalApi']>; apiKey?: string; clearApiKey?: boolean }) {
    const current = this.data.externalApi;
    const settings = normalizeExternalApi(current, p.settings === undefined ? {} : p.settings);
    if (p.apiKey !== undefined && typeof p.apiKey !== 'string') throw Error('密钥格式无效。');
    const oldKey = readApiKey(this.dir);
    const key = p.clearApiKey !== undefined && flag(p.clearApiKey) ? '' : p.apiKey?.trim() ?? oldKey;
    if (key && (settings.url.includes(key) || settings.model.includes(key)))
      throw Error('请仅在密钥栏中填写凭据。');
    if (oldKey && key === oldKey && current.url && p.apiKey === undefined &&
        (!settings.url || new URL(current.url).origin !== new URL(settings.url).origin)) throw Error('更换外部 API 站点时请重新填写或清除密钥。');
    if (p.apiKey !== undefined || p.clearApiKey) writeApiKey(this.dir, key);
    try { this.updateLibrary({ externalApi: settings }); }
    catch (error) {
      if (key !== oldKey) writeApiKey(this.dir, oldKey);
      throw error;
    }
    return this.getExternalApi();
  }
  testExternalModels(p: ModelOverrides = {}) {
    return testExternalModels(this.data.externalApi, readApiKey(this.dir), p, this.proxy);
  }
  // Story and library writes replace their objects. Drop snapshots on publication,
  // including library-only edits that leave the requesting story revision unchanged.
  private readonly helperTransfers = new Map<string, {
    story: Story; expanded: boolean; key: string; bytes: Buffer; digest: string;
    next: number; timer: NodeJS.Timeout;
  }>();
  private dropHelperTransfer(id: string) {
    clearTimeout(this.helperTransfers.get(id)?.timer);
    this.helperTransfers.delete(id);
  }
  private pruneHelperTransfers(all = false) {
    for (const [id, t] of this.helperTransfers)
      if (all || !this.stories.includes(t.story)) this.dropHelperTransfer(id);
  }
  helperChunk(p: Revision & { key: string; offset: number; expanded?: boolean; digest?: string; transferId?: string; abort?: boolean }) {
    const s = this.get(p);
    if (!bridged(s) || s.revision !== p.revision) throw Error('助手已关闭或周目已更新，请刷新。');
    const { offset, key } = p, expanded = p.expanded === true;
    const invalid = () => Error('助手分片无效或资源已更新，请刷新。');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= 16 * 1024 * 1024) throw invalid();
    const pool = this.helperTransfers;
    if (p.abort === true) {
      const t = p.transferId && pool.get(p.transferId);
      if (!t || t.story !== s || t.key !== key || t.expanded !== expanded || t.digest !== p.digest) throw invalid();
      this.dropHelperTransfer(p.transferId!);
      return { transferId: p.transferId, digest: t.digest, total: t.bytes.length, offset, data: '' };
    }
    // Old readers echo only the digest. Independent cursors allow identical concurrent downloads.
    let transferId = p.transferId;
    if (offset && transferId === undefined) {
      transferId = [...pool].find(([, t]) => t.story === s && t.key === key && t.expanded === expanded &&
        t.digest === p.digest && t.next === offset)?.[0];
    }
    let snapshot;
    if (offset) {
      const t = transferId && pool.get(transferId);
      if (!t || t.story !== s || t.key !== key || t.expanded !== expanded || t.digest !== p.digest ||
          t.next !== offset || offset >= t.bytes.length) throw invalid();
      snapshot = t;
    } else {
      transferId = randomUUID();
      snapshot = this.buildHelperSnapshot(s, p);
    }
    const { bytes, digest } = snapshot;
    const chunk = bytes.subarray(offset, offset + 192 * 1024);
    const next = offset + chunk.length;
    if (next === bytes.length) this.dropHelperTransfer(transferId!);
    else if (offset) pool.get(transferId!)!.next = next;
    else {
      let size = bytes.length;
      for (const t of pool.values()) size += t.bytes.length;
      for (const [id, t] of pool) {
        if (pool.size < 8 && size <= 32 * 1024 * 1024) break;
        size -= t.bytes.length;
        this.dropHelperTransfer(id);
      }
      const timer = setTimeout(() => this.dropHelperTransfer(transferId!), 60000);
      timer.unref();
      pool.set(transferId!, { story: s, key, expanded, bytes, digest, next, timer });
    }
    return { transferId, digest, total: bytes.length, offset, data: chunk.toString('base64') };
  }
  private buildHelperSnapshot(s: Story, p: { key: string; expanded?: boolean }) {
    const { preset, books } = resources(s, this.data);
    const bundle = helperPackage(s, this.data, preset, p.expanded === true);
    const versions: Record<string, string> = {};
    const vars = bundle.variables;
    versions.global = variableVersion('global', '', vars.global);
    versions.character = variableVersion('character', s.cardId, vars.character);
    for (const { id, data } of bundle.scripts)
      versions['script:' + id] = variableVersion('script', id, vars.script[id] ?? data ?? {});
    for (const [id, value] of Object.entries(vars.extension))
      versions['extension:' + id] = variableVersion('extension', id, value);
    if (p.expanded === true) {
      for (const book of books) versions['book:' + book.name] ??= bookVersion(book);
      const embedded = s.embeddedLorebookEnabled && s.card.embeddedLorebook;
      if (embedded) versions['book:' + embedded.name] = bookVersion(embedded, s.id);
      versions['regex:global'] = regexVersion('global', this.data.regexScripts);
      versions['regex:character'] = regexVersion(s.id, s.card.regexScripts);
      if (preset) {
        const v = presetVersions(preset);
        versions['preset:' + preset.name] = v.body;
        versions.preset = v.variables;
        versions['regex:preset'] = v.regex;
      }
    }
    if (helperDigest(bundle.scripts) !== p.key) throw Error('脚本已更新，请刷新。');
    const bytes = Buffer.from(JSON.stringify({ ...bundle, versions }));
    if (bytes.length > 16 * 1024 * 1024) throw Error('助手资源超过 16 MiB。');
    return { bytes, digest: createHash('sha256').update(bytes).digest('hex') };
  }

  helperList() { return { helperScripts: this.data.helperScripts }; }
  saveHelper(raw: unknown) {
    const parsed = helperInput.safeParse(raw);
    if (!parsed.success) throw Error('助手脚本无效，名称须为 1–120 字，正文最多 512 KiB，说明最多 2 KiB。');
    const p = parsed.data, scripts = this.data.helperScripts;
    const old = p.id ? byId(scripts, p.id, '助手脚本') : null;
    const script = { id: old?.id ?? randomUUID(), name: p.name, content: p.content,
      enabled: p.enabled ?? old?.enabled ?? false, info: p.info ?? old?.info ?? '' };
    const helperScripts = old ? scripts.map(item => item === old ? script : item) : [...scripts, script];
    if (jsonBytes(helperScripts) > 1024 * 1024) throw Error('全局助手脚本库超过 1 MiB。');
    this.updateLibrary({ helperScripts });
    return { script, helperScripts };
  }
  toggleHelper({ id, enabled }: Ref & { enabled: boolean }) {
    const old = byId(this.data.helperScripts, id, '助手脚本');
    const script = { ...old, enabled: flag(enabled) };
    const helperScripts = this.data.helperScripts.map(item => item === old ? script : item);
    this.updateLibrary({ helperScripts });
    return { script, helperScripts };
  }
  deleteHelper({ id }: Ref) {
    const old = byId(this.data.helperScripts, id, '助手脚本');
    this.updateLibrary({ helperScripts: this.data.helperScripts.filter(item => item !== old) });
    return this.helperList();
  }
  toggleCardHelper(p: Revision & { scriptId: string; enabled: boolean }) {
    const s = this.idle(p), scripts = s.card.tavernHelperScripts ?? [];
    const enabled = flag(p.enabled);
    if (!scripts.some(script => script.id === p.scriptId)) throw Error('卡片助手脚本不存在。');
    const tavernHelperScripts = scripts.map(script => script.id === p.scriptId ? { ...script, enabled } : script);
    return this.saveCard(s, { ...s.card, tavernHelperScripts });
  }
  library() {
    const { defaultConfig, ...status } = this.directorStatus();
    return {
      ...status, cardReplacement: true, branchReplay: true, storyCopy: true, versions: hostVersions(), defaultDirector: defaultConfig, ...this.imageSettingsView(), ...this.defaultsView(),
      externalApi: this.getExternalApi(), helperScripts: this.data.helperScripts.map(helperSummary),
      paddingCorpus: BUILTIN_PADDING_CORPUS.map(({ id, title }) => ({ id, title })),
      builtinSensitiveWordCount: BUILTIN_SENSITIVE_WORDS.length,
      stories: this.list(), setup: SETUP, warnings: [...this.warnings], ...this.presetList(), ...this.lorebookList(),
      ...this.personaList(), ...this.regexList(),
    };
  }
  private updateLibrary(changes: Partial<Library>, revise?: (s: Story) => Story) {
    const data = { ...this.data, ...changes };
    if (revise) {
      const stories = this.stories.map(s => {
        const next = revise(s);
        if (next === s) return s;
        const revised = { ...keepSignatures(s, next), revision: s.revision + 1 };
        // A dispatched turn already has a baseline. Do not reinitialize it or
        // include its pending input and archive in the initial snapshot guard.
        if (s.pending || s.draft || s.floors.length) {
          if (s.personaId !== null && next.personaId === s.personaId && changes.personas)
            this.checkInitialView(revised, data);
          return revised;
        }
        return this.prepare(revised, data);
      });
      // Remove references first so an interrupted deletion cannot leave a dangling ID.
      if (stories.some((s, i) => s !== this.stories[i])) {
        writeJson(this.file, stories);
        this.stories = stories;
        this.pruneHelperTransfers();
      }
    }
    writeJson(this.libraryFile, data);
    this.data = data;
    this.pruneHelperTransfers(true);
  }
  importPreset({ json, name }: Import, withScripts = true) {
    const raw = JSON.parse(json);
    const preset = parsePresetJson(raw, {
      id: randomUUID(), name: name?.trim() || (typeof raw?.name === 'string' && raw.name.trim()) || undefined,
    });
    if (!withScripts) delete preset.tavernHelperScripts;
    if (preset.tavernHelperScripts) preset.tavernHelperScripts = withHelperScriptIds(preset.tavernHelperScripts);
    checkSize(preset, '预设');
    this.updateLibrary({ presets: [...this.data.presets, preset] });
    return preset;
  }
  getPreset({ id }: Ref) { return byId(this.data.presets, id, '预设'); }
  togglePrompt({ id, identifier, enabled }: Ref & { identifier: string; enabled: boolean }) {
    const preset = this.getPreset({ id });
    if (!preset.prompts.some(p => p.identifier === identifier)) throw Error('预设条目不存在。');
    const prompts = preset.prompts.map(p => p.identifier !== identifier ? p :
      { ...p, enabled: flag(enabled), unused: enabled ? false : p.unused });
    return this.savePreset(preset, { ...preset, prompts });
  }
  editPrompt(p: Ref, remove: boolean) {
    const preset = this.getPreset(p);
    return this.savePreset(preset, editors.editPrompt(preset, p, remove));
  }
  private savePreset(preset: Preset, next: Preset) {
    checkSize(next, '预设');
    this.updateLibrary({ presets: this.data.presets.map(p => p === preset ? next : p) });
    return next;
  }
  deletePreset({ id }: Ref) {
    const preset = this.getPreset({ id });
    this.updateLibrary({ presets: this.data.presets.filter(p => p !== preset) },
      s => s.presetId === id ? { ...s, presetId: null } : s);
    return { id };
  }
  importLorebook({ json, name }: Import) {
    const book = parseLorebookJson(JSON.parse(json), name?.trim() || undefined, randomUUID());
    if (name?.trim()) book.name = name.trim();
    checkSize(book, '世界书');
    this.updateLibrary({ lorebooks: [...this.data.lorebooks, book] });
    return book;
  }
  getLorebook({ id }: Ref) { return byId(this.data.lorebooks, id, '世界书'); }
  createLorebook({ name }: { name: string }) {
    return this.importLorebook({ json: '{}', name: editors.bookName(name) });
  }
  toggleEntry({ id, uid, enabled }: Ref & { uid: string | number; enabled: boolean }) {
    return this.editEntry({ id, uid: String(uid), enabled }, 'toggle');
  }
  editEntry(p: Ref & editors.EntryChange, op: 'save' | 'delete' | 'toggle') {
    const book = this.getLorebook(p);
    const next = editors.editBook(book, op, p);
    checkSize(next, '世界书');
    this.updateLibrary({ lorebooks: this.data.lorebooks.map(b => b === book ? next : b) });
    return next;
  }
  deleteLorebook({ id }: Ref) {
    const book = this.getLorebook({ id });
    this.updateLibrary({ lorebooks: this.data.lorebooks.filter(b => b !== book),
      ...(this.data.globalLorebookIds?.includes(id) && { globalLorebookIds: this.data.globalLorebookIds.filter(x => x !== id) }) },
      s => s.lorebookIds.includes(id) || s.helperChatLorebookId === id ? { ...s,
        lorebookIds: s.lorebookIds.filter(x => x !== id),
        ...(s.helperChatLorebookId === id && { helperChatLorebookId: undefined }) } : s);
    return { id };
  }
  savePersona({ id, name, description }: Omit<Persona, 'id'> & { id?: string }) {
    const old = id === undefined ? undefined : byId(this.data.personas, id, '人设');
    if (typeof description !== 'string' || Buffer.byteLength(description) > 8 * 1024)
      throw Error('人设描述不能超过 8 KiB。');
    const persona = { ...old, id: old?.id ?? randomUUID(), name: playerName(name), description };
    const personas = old ? this.data.personas.map(p => p === old ? persona : p) : [...this.data.personas, persona];
    this.updateLibrary({ personas }, s => old && s.personaId === old.id
      ? { ...s, player: s.player === old.name ? persona.name : s.player } : s);
    return persona;
  }
  activatePersona({ id }: Ref) {
    const persona = byId(this.data.personas, id, '人设');
    this.updateLibrary({ activePersonaId: id });
    return persona;
  }
  deletePersona({ id }: Ref) {
    if (id === this.data.activePersonaId) throw Error('不能删除当前默认人设。');
    const persona = byId(this.data.personas, id, '人设');
    this.updateLibrary({ personas: this.data.personas.filter(p => p !== persona),
      cardPersonas: keptBindings(this.data.cardPersonas, (_, bound) => bound !== id) },
      s => s.personaId === id ? { ...s, personaId: null } : s);
    return { id };
  }
  /** Makes a persona the card's default for new playthroughs, and picks it for this one. */
  bindPersona(p: Revision & { personaId: string | null }) {
    const s = this.idle(p), previous = this.data.cardPersonas;
    if (p.personaId === null) {
      this.updateLibrary({ cardPersonas: withBinding(previous, s.cardId, null) });
      return { ...this.personaList(), view: this.view(s) };
    }
    if (typeof p.personaId !== 'string') throw Error('人设编号无效。');
    const next = this.configured(s, { id: s.id, revision: s.revision, personaId: p.personaId });
    const cardPersonas = withBinding(previous, s.cardId, p.personaId)!;
    // Build the answer first, and undo the binding if the playthrough cannot be saved: both or neither.
    const response = checkedResponse({ ...this.personaList(), cardPersonas, view: this.view(next) });
    this.updateLibrary({ cardPersonas });
    try { this.save(next); }
    catch (error) {
      this.updateLibrary({ cardPersonas: previous });
      throw error;
    }
    return response;
  }
  // The card's default persona, if it has one, for a playthrough that starts fresh.
  private asBound(s: Story): Story {
    const persona = boundPersona(this.data, s.cardId);
    return persona ? { ...s, personaId: persona.id, player: persona.name } : s;
  }
  importRegex({ json }: Import) {
    const limit = 1024 * 1024;
    if (Buffer.byteLength(json) > limit) throw Error('单次导入的正则超过 1 MiB。');
    const ids = new Set(this.data.regexScripts.map(r => r.id));
    const imported = parseRegexImportJson(JSON.parse(json)).map(r => {
      const id = r.id?.trim() && !ids.has(r.id) ? r.id : randomUUID();
      ids.add(id);
      return { ...r, id };
    });
    const regexScripts = [...this.data.regexScripts, ...imported];
    this.saveRegexLibrary(regexScripts);
    return imported;
  }
  saveRegex(p: unknown) {
    const rules = this.data.regexScripts;
    const next = editors.editRegex(rules, p);
    this.saveRegexLibrary(rules.some(r => r.id === next.id)
      ? rules.map(r => r.id === next.id ? next : r) : [...rules, next]);
    return regexDetail(next);
  }
  private saveRegexLibrary(regexScripts: Library['regexScripts']) {
    if (jsonBytes(regexScripts) > 1024 * 1024) throw Error('正则库累计超过 1 MiB。');
    this.updateLibrary({ regexScripts });
  }
  toggleRegex({ id, disabled }: Ref & { disabled: boolean }) {
    const rule = byId(this.data.regexScripts, id, '正则');
    const next = { ...rule, disabled: flag(disabled) };
    this.saveRegexLibrary(this.data.regexScripts.map(r => r === rule ? next : r));
    return next;
  }
  deleteRegex({ id }: Ref) {
    const rule = byId(this.data.regexScripts, id, '正则');
    this.updateLibrary({ regexScripts: this.data.regexScripts.filter(r => r !== rule) });
    return { id };
  }
  async catalog() {
    const run = rpcRunner(this.run);
    const results = await Promise.allSettled(THREAD_HARNESSES.map(h => run(['harness', 'inspect', h])));
    const threads: { id: Harness; ready: boolean; models: ReturnType<typeof modelsFor> }[] = THREAD_HARNESSES.map((id, i) => {
      const result = results[i];
      const reply = result.status === 'fulfilled' ? result.value : undefined;
      if (!reply || (reply.harnessId && reply.harnessId !== id)) return { id, ready: false, models: [] };
      return { id, ready: reply.inspection?.status === 'ready', models: modelsFor(reply) };
    });
    // Gemini picks its model in its own window; ready means the bridge and the helper are installed.
    this.gemini.refresh();
    return { harnesses: [...threads, { id: GEMINI_APP, ready: this.gemini.ready(), models: [] }] };
  }
  /** Keys some story still waits on; a Gemini sweep leaves their handoff files alone. */
  private activeKeys() {
    return new Set(this.stories.flatMap(s => [s.pending?.key, s.backgroundJob?.key].filter((k): k is string => !!k)));
  }
  geminiStatus() {
    this.gemini.sweep(this.activeKeys());
    return this.gemini.status();
  }
  geminiSetup(p: { nodePath?: unknown } = {}) {
    const nodePath = record(p).nodePath;
    if (nodePath !== undefined && typeof nodePath !== 'string') throw Error('Node 路径无效。');
    privateDir(this.handoffDir);
    return this.gemini.install({ nodePath: nodePath?.trim() });
  }
  geminiProbe() { return this.gemini.probe(); }
  async available() {
    return (await this.catalog()).harnesses.filter(h => h.ready).map(h => h.id);
  }
  private checkInitialView(s: Story, data: Library) {
    const initial = view({ ...s, pending: undefined, draft: undefined, floors: [] }, data);
    if (Buffer.byteLength(JSON.stringify(initial)) > VIEW_LIMIT) throw viewError();
  }
  private prepare(s: Story, data = this.data) {
    const { books } = resources(s, data);
    if (!s.floors.length) {
      s.initState = resolveInitState(s.card, books, s.embeddedLorebookEnabled, s.greetingIndex, s.player);
    }
    this.checkInitialView(s, data);
    return s;
  }
  async ensureEjs() {
    await ensureHostEjsLoaded();
  }
  private opening(s: Story) {
    const { books, persona } = resources(s, this.data);
    return renderOpening(s, persona, books, characterVariables(s, this.data));
  }
  private table(s: Story) { return addons.readTableDbState(this.dir, s, this.warnings); }
  private archive(s: Story) { return addons.readAnalyzerState(this.dir, s, this.warnings); }
  private memory(s: Story, input?: string) {
    const plan = s.pendingPlotPlan;
    return { tableDbState: s.tableDbConfig.enabled ? this.table(s) : null,
      rubyLorebook: s.analyzerSettings.enabled ? this.archive(s).chatLorebook : null,
      plotPlan: s.plotPlannerConfig.enabled && plan?.storyKey === s.id && input && plan.inputHash === addons.hashText(input.trim()) ? plan : null };
  }
  async ensureEjsForStory(s: Story) {
    if (s.ejsEnabled && !isHostEjsLoaded() && hasEjsInStory(s, this.data, this.memory(s))) await this.ensureEjs();
  }
  /** Before a run that may start as the card's bound persona, whose description can hold a template. */
  async ensureEjsForBinding(p: Ref) {
    const s = this.get(p);
    await this.ensureEjsForStory(s);
    await this.ensureEjsForStory(this.asBound(s));
  }
  previewReplacement(id: string, kind: string, data: string) {
    const { cardId } = this.get({ id });
    if (kind !== 'card_png' && kind !== 'card_json') throw Error('请上传 PNG 或 JSON 角色卡。');
    const bytes = kind === 'card_png' ? Buffer.from(data, 'base64') : undefined;
    const incoming = storeCard(bytes ? parseCharacterCardPng(bytes) : parseCharacterCardJson(JSON.parse(data)));
    const png = bytes && bytes.length <= IMAGE_LIMIT ? bytes : undefined;
    const token = randomUUID();
    const preview: Replacement = { expires: Date.now() + 300000, cardId, incoming, png, runs: new Map() };
    const runs = this.stories.filter(s => s.cardId === cardId).map(s => {
      const changes = replacementChanges(s.card, incoming);
      preview.runs.set(s.id, { revision: s.revision, avatar: s.card.avatarImage, changes });
      return { id: s.id, name: s.playthroughName, count: s.floors.length, changes };
    });
    const result = checkedResponse({ token, avatar: !!png, oversizedAvatar: !!bytes && !png, runs });
    while (this.replacements.size >= 3) this.replacements.delete(this.replacements.keys().next().value!);
    this.replacements.set(token, preview);
    return result;
  }

  async applyReplacement(p: ReplacementSelection) {
    const preview = this.replacements.get(p.token);
    if (!preview || preview.expires <= Date.now()) {
      this.replacements.delete(p.token);
      throw Error('预览已失效，请重新选择文件。');
    }
    const avatar = p.avatar === true;
    if (avatar && !preview.png) throw Error('预览中没有可更新的头像。');
    if (!Array.isArray(p.targets) || p.targets.length > preview.runs.size || (!p.targets.length && !avatar))
      throw Error('请选择要更新的周目和字段。');
    const edits = new Map<string, string[]>();
    for (const target of p.targets) {
      if (!target || !preview.runs.has(target.id) || edits.has(target.id)) throw Error('周目不在预览中或重复选择。');
      edits.set(target.id, target.fields);
    }
    // Loading QuickJS can yield. Do it before the final idle/revision checks for the whole batch.
    for (const id of edits.keys()) await this.ensureEjsForStory(this.get({ id }));
    if (preview !== this.replacements.get(p.token) || preview.expires <= Date.now()) throw Error('请重新预览角色卡。');
    const group = this.stories.filter(s => s.cardId === preview.cardId);
    const targets = avatar ? group : group.filter(s => edits.has(s.id));
    if (targets.length !== (avatar ? preview.runs.size : edits.size)) throw Error('周目已更新，请重新预览。');
    const changes = new Map<string, Story>();
    for (const s of targets) {
      const prior = preview.runs.get(s.id);
      if (!prior || prior.avatar !== s.card.avatarImage) throw Error('角色卡已更新，请重新预览。');
      this.idle({ id: s.id, revision: prior.revision });
      const next = edits.has(s.id) ? replaceFields(s, preview, edits.get(s.id)!, p.confirmScripts === true) : { ...s };
      next.revision++;
      changes.set(s.id, next);
    }
    let image: string | undefined;
    try {
      if (avatar) image = this.images.save(preview.png!);
      for (const story of changes.values()) {
        if (image) story.card = { ...story.card, avatarImage: image };
        checkSize(story.card, '卡片文本');
        if (edits.has(story.id)) {
          const old = this.get(story);
          if (Boolean(this.opening(old).trim()) !== Boolean(this.opening(story).trim()) &&
              (addons.hasTableDbDataToProtect(this.table(old)) || this.archive(old).lastProcessedOrdinal))
            throw Error('此周目已有记忆数据，不能改变开场是否为空。请保留原开场或另开周目。');
          this.checkInitialView(story, this.data);
        }
        checkedResponse(this.view(story));
      }
      const next = this.stories.map(s => changes.get(s.id) ?? s);
      const result = checkedResponse({ updated: [...changes.keys()], stories: this.list(next) });
      writeJson(this.file, next);
      this.stories = next;
      this.replacements.delete(p.token);
      this.pruneHelperTransfers();
      return result;
    } catch (error) {
      if (image && !this.stories.some(s => s.card.avatarImage === image)) rmSync(join(this.images.dir, image), { force: true });
      throw error;
    }
  }

  private initialStory({json,png,player,personaId}: Create): Story {
    if (!json && !png) throw Error('请选择角色卡。');
    const bytes = png ? Buffer.from(png, 'base64') : null;
    const card = storeCard(bytes ? parseCharacterCardPng(bytes) : parseCharacterCardJson(JSON.parse(json!)));
    // As in SillyTavern, a PNG card's picture is the character's avatar.
    if (bytes && bytes.length <= IMAGE_LIMIT) {
      try { card.avatarImage = this.images.save(bytes); } catch { /* A card without a usable picture keeps none. */ }
    }
    const persona = this.data.personas.find(p => p.id === personaId);
    const name = persona?.name || [...(player?.trim() ?? '')].slice(0, 64).join('') ||
      byId(this.data.personas, this.data.activePersonaId, '默认人设').name;
    const id = randomUUID();
    return {
      ...storyDefaults(), ...this.data.newStoryDefaults, id, cardId: id, revision: 0, card, player: name,
      personaId: persona?.id ?? null, floors: [], bindings: {},
    };
  }
  create(p: Create) {
    return this.save(this.prepare(this.initialStory(p)));
  }
  async createForHost(p: Create, uploaded = false, withScripts = true) {
    if (!uploaded && jsonBytes(p) >= IPC_LIMIT) throw Error('角色卡超过 2 MiB，请使用分片上传。');
    const story = this.initialStory(p);
    if (!withScripts) delete story.card.tavernHelperScripts;
    await this.ensureEjsForStory(story);
    const view = this.view(this.prepare(story));
    const result = uploaded ? { view, stories: this.list([story, ...this.stories]) } : view;
    checkedResponse(result);
    this.save(story);
    return result;
  }
  // Older floors for the reader, read-only: the page ends just before `before` (a 1-based floor index).
  floorsPage(p: Ref & { before: number }) {
    const s = this.get(p);
    const before = inRange(p.before, 2, s.floors.length + 1, '楼层');
    const { preset, persona, books, globalRegex } = resources(s, this.data);
    const { floors, hasRich } = floorItems(s, resolveRegexScripts(globalRegex, preset, s.card), persona, books, before - 1, this.data);
    return { id: s.id, revision: s.revision, floors, ...(hasRich && { hasRichDisplay: true }) };
  }
  view(s: Story) {
    return view(s, this.data, s.tableDbConfig.enabled ? this.table(s) : null,
      s.analyzerSettings.enabled ? this.archive(s) : null);
  }
  private configuredStory(s: Story, p: Configuration) {
    const next = { ...s, revision: s.revision + 1 };
    if (p.dispatchMode !== undefined) next.dispatchMode = dispatchMode(p.dispatchMode);
    if (p.directorMode !== undefined) next.directorMode = directorMode(p.directorMode);
    if (p.subagentTier !== undefined) next.subagentTier = subagentTier(p.subagentTier);
    if (p.writerRole !== undefined) next.writerRole = writerSlug(p.writerRole);
    if (p.writerModels !== undefined) {
      if (!p.writerModels || typeof p.writerModels !== 'object' || Array.isArray(p.writerModels))
        throw Error('写手模型配置无效。');
      next.writerModels = {};
      for (const [h, config] of Object.entries(p.writerModels)) next.writerModels[threadTarget(h)] = writerConfig(config);
    }
    if (p.sensitiveFilterConfig !== undefined) next.sensitiveFilterConfig = editors.filterConfig(s, p.sensitiveFilterConfig);
    if (p.promptPaddingConfig !== undefined) next.promptPaddingConfig = editors.paddingConfig(s, p.promptPaddingConfig);
    if (p.ejsEnabled !== undefined) next.ejsEnabled = flag(p.ejsEnabled);
    if (p.richDisplayEnabled !== undefined) next.richDisplayEnabled = flag(p.richDisplayEnabled);
    if (p.imageHosts !== undefined) next.imageHosts = imageHostsOf(p.imageHosts, true);
    if (p.richBridgeEnabled !== undefined) next.richBridgeEnabled = flag(p.richBridgeEnabled);
    if (p.helperAccess !== undefined) next.helperAccess = helperAccessOf(p.helperAccess, true);
    if (p.backgroundExecutor !== undefined) {
      if (p.backgroundExecutor !== 'director' && p.backgroundExecutor !== 'external_api') throw Error('后台执行器无效。');
      next.backgroundExecutor = p.backgroundExecutor;
    }
    if (p.memoryLongTermMode !== undefined) {
      if (!['light_summary', 'table_db_takeover', 'hybrid_both'].includes(p.memoryLongTermMode))
        throw Error('长期记忆模式无效。');
      next.memoryLongTermMode = p.memoryLongTermMode;
    }
    if (p.tableDbConfig !== undefined) {
      next.tableDbConfig = mergedSettings(s.tableDbConfig, p.tableDbConfig, resolveTableDatabaseConfig);
      if (next.tableDbConfig.customTemplateJson !== s.tableDbConfig.customTemplateJson) {
        addons.parseTemplate(next.tableDbConfig.customTemplateJson ?? '');
        if (addons.hasTableDbDataToProtect(this.table(s))) throw Error('请通过导入模板确认覆盖。');
      }
    }
    if (p.plotPlannerConfig !== undefined) {
      next.plotPlannerConfig = mergedSettings(s.plotPlannerConfig, p.plotPlannerConfig, resolvePlotPlannerConfig);
      if (!next.plotPlannerConfig.enabled) delete next.pendingPlotPlan;
    }
    // Turning goal mode off keeps the ledger for when it is turned on again.
    if (p.plotGoalsConfig !== undefined) next.plotGoalsConfig = patchGoalsConfig(s.plotGoalsConfig, p.plotGoalsConfig);
    if (p.analyzerSettings !== undefined) {
      next.analyzerSettings = mergedSettings(s.analyzerSettings, p.analyzerSettings);
      const id = next.analyzerSettings.activePresetId;
      if (id && !addons.effectiveAnalyzerConfig(next).config?.presets.some(preset => preset.id === id))
        throw Error('分析方案不存在。');
    }
    if (p.memoryEnabled !== undefined) next.memoryEnabled = flag(p.memoryEnabled);
    const [hMin, hMax] = CONTEXT_LIMITS.historyFloors, [sMin, sMax] = CONTEXT_LIMITS.summaryFloors;
    const [lMin, lMax] = CONTEXT_LIMITS.summaryLength;
    if (p.historyFloors !== undefined)
      next.historyFloors = inRange(p.historyFloors, hMin, hMax, `历史楼层数（${hMin}–${hMax}）`);
    if (p.summaryFloors !== undefined)
      next.summaryFloors = inRange(p.summaryFloors, sMin, sMax, `摘要条数上限（${sMin}–${sMax}）`);
    if (p.summaryLength !== undefined)
      next.summaryLength = inRange(p.summaryLength, lMin, lMax, `摘要长度（${lMin}–${lMax}）`);
    if (p.summaryPrompt !== undefined) {
      if (typeof p.summaryPrompt !== 'string' || Buffer.byteLength(p.summaryPrompt) > SUMMARY_PROMPT_BYTES)
        throw Error('摘要要求不能超过 4 KiB。');
      next.summaryPrompt = p.summaryPrompt.trim();
    }
    if (p.presetSummary !== undefined) next.presetSummary = flag(p.presetSummary);
    if (p.layeredSummary !== undefined) next.layeredSummary = flag(p.layeredSummary);
    if (p.loreRecursion !== undefined) next.loreRecursion = flag(p.loreRecursion);
    if (p.loreWholeWords !== undefined) next.loreWholeWords = flag(p.loreWholeWords);
    if (p.unknownTagMode !== undefined) {
      if (!UNKNOWN_TAG_MODES.includes(p.unknownTagMode)) throw Error('自定义标签显示方式无效。');
      next.unknownTagMode = p.unknownTagMode;
    }
    if (p.recentFullFloors !== undefined)
      next.recentFullFloors = inRange(p.recentFullFloors, 1, 50, '保留全文楼层数（1–50）');
    if (p.playthroughName !== undefined) next.playthroughName = playthroughName(p.playthroughName);
    if (p.preferredHarness !== undefined)
      next.preferredHarness = p.preferredHarness === null ? null : target(p.preferredHarness);
    if (p.presetId !== undefined) next.presetId = p.presetId;
    if (p.lorebookIds !== undefined) {
      if (!Array.isArray(p.lorebookIds)) throw Error('世界书列表无效。');
      next.lorebookIds = [...new Set(p.lorebookIds)];
      if (next.helperChatLorebookId && !next.lorebookIds.includes(next.helperChatLorebookId)) delete next.helperChatLorebookId;
    }
    if (p.embeddedLorebookEnabled !== undefined) next.embeddedLorebookEnabled = flag(p.embeddedLorebookEnabled);
    if (p.personaId !== undefined) {
      next.personaId = p.personaId;
      if (p.personaId !== null) next.player = byId(this.data.personas, p.personaId, '人设').name;
    }
    if (p.player !== undefined) next.player = playerName(p.player);
    if (p.authorsNote !== undefined) {
      if (typeof p.authorsNote !== 'string' || Buffer.byteLength(p.authorsNote) > 16 * 1024)
        throw Error('作者注释不能超过 16 KiB。');
      next.authorsNote = p.authorsNote;
    }
    if (p.authorsNoteEnabled !== undefined) next.authorsNoteEnabled = flag(p.authorsNoteEnabled);
    if (p.authorsNoteDepth !== undefined)
      next.authorsNoteDepth = p.authorsNoteDepth === null ? null : inRange(p.authorsNoteDepth, 0, 99, '作者注释深度（0–99）');
    if (p.authorsNoteRole !== undefined) {
      if (!['system', 'user', 'assistant'].includes(p.authorsNoteRole)) throw Error('作者注释角色无效。');
      next.authorsNoteRole = p.authorsNoteRole;
    }
    if (p.authorsNoteInterval !== undefined)
      next.authorsNoteInterval = inRange(p.authorsNoteInterval, 0, 99, '作者注释间隔（0–99）');
    if (p.greetingIndex !== undefined) {
      if (s.floors.length) throw Error('已有楼层，不能切换开场白。');
      if (!Number.isInteger(p.greetingIndex) || p.greetingIndex < 0 ||
          p.greetingIndex > (s.card.alternateGreetings?.length ?? 0)) throw Error('开场白序号无效。');
      if (s.greetingIndex !== p.greetingIndex) delete next.pendingPlotPlan;
      next.greetingIndex = p.greetingIndex;
    }
    return next;
  }
  async configureForHost(p: Configuration) {
    const next = this.configuredStory(this.idle(p), p);
    await this.ensureEjsForStory(next);
    // Re-check the revision and bindings after the asynchronous load.
    return this.view(this.configure(p));
  }
  // The change as it would be saved, signatures included, checked but not written.
  private configured(s: Story, p: Configuration, chatBinding?: { id?: string }) {
    const next = keepSignatures(s, this.configuredStory(s, p));
    if (chatBinding) next.helperChatLorebookId = chatBinding.id;
    if (!s.floors.length && next.greetingIndex === s.greetingIndex && next.player === s.player &&
        next.embeddedLorebookEnabled === s.embeddedLorebookEnabled &&
        JSON.stringify(next.lorebookIds) === JSON.stringify(s.lorebookIds)) {
      this.checkInitialView(next, this.data);
    } else this.prepare(next);
    return next;
  }
  configure(p: Configuration, chatBinding?: { id?: string }) {
    const s = this.idle(p);
    const next = this.configured(s, p, chatBinding);
    if (next.tableDbConfig.customTemplateJson !== s.tableDbConfig.customTemplateJson) {
      const db = addons.newTableDb(next);
      if (next.tableDbConfig.customTemplateJson) next.tableDbConfig.customTemplateJson = addons.exportTemplate(db);
      this.saveTable(next, db);
      return next;
    }
    if (next.tableDbConfig.customTemplateName !== s.tableDbConfig.customTemplateName) {
      const db = this.table(s);
      db.templateName = next.tableDbConfig.customTemplateName || addons.newTableDb(next).templateName;
      this.saveTable(next, db);
      return next;
    }
    return this.save(next);
  }
  get(p:{id:string}) {
    const s=this.stories.find(x=>x.id===p.id);
    if (!s) throw Error('存档不存在。');
    return s;
  }
  private idle(p: Revision) {
    const s=this.get(p);
    if (s.backgroundJob) throw Error('后台分析任务正在进行，请等待完成或先停止。');
    if (s.draft) throw Error(DRAFT_BLOCKED);
    if (s.pending || s.revision!==p.revision) throw Error('存档正在生成或已更新，请刷新。');
    return s;
  }
  filterPreview(p: Ref & { text: string; config?: Partial<Story['sensitiveFilterConfig']> }) {
    const s = this.get(p);
    const config = p.config === undefined ? s.sensitiveFilterConfig : editors.filterConfig(s, p.config);
    return filterSensitiveWordsToBopomofo(editors.previewText(p.text), config, { forceEnable: true });
  }
  editVars(p: Revision & { key?: string; value?: string }, op: 'set' | 'delete' | 'clear') {
    const s = this.idle(p);
    const chatVariables = editors.variables(s, op, p.key, p.value);
    const helperJsonKeys = (s.helperJsonKeys ?? []).filter(key => Object.hasOwn(chatVariables, key) && key !== p.key?.trim());
    const next = { ...s, revision: s.revision + 1, chatVariables, helperJsonKeys };
    this.checkInitialView(next, this.data);
    const result = checkedResponse(this.view(next));
    this.save(next);
    return result;
  }
  helperVars(p: Revision & { variables: Record<string, string> }) {
    const s = this.idle(p);
    if (!s.richDisplayEnabled || !s.richBridgeEnabled || !p.variables || typeof p.variables !== 'object' ||
        Array.isArray(p.variables) || jsonBytes(p.variables) > 64 * 1024) throw Error('助手变量无效或超过 64 KiB。');
    const next = { ...s, revision: s.revision + 1, ...protectedChat(s) };
    for (const [key, value] of Object.entries(p.variables)) {
      if (/^[_$]/.test(key) || key === 'stat_data') continue;
      if (key !== key.trim() || /[{}\n]|::/.test(key)) throw Error('变量名无效。');
      next.chatVariables = editors.variables(next, 'set', key, value);
    }
    this.checkInitialView(next, this.data);
    const result = checkedResponse(this.view(next));
    this.save(next);
    return result;
  }
  // ---------- Tavern Helper writes. The reader checks each request against the story's switches and
  // asks the player where a switch is off; the backend checks the same switches again.
  private helperWrite(p: Revision & { reviewed?: unknown }, story = true) {
    const s = story ? this.idle(p) : this.get(p);
    if (!bridged(s)) throw Error('本故事没有启用酒馆助手。');
    if (!story && s.revision !== p.revision) throw Error('周目已更新，请刷新。');
    if (!helperAccessOf(s.helperAccess).directWrite && p.reviewed !== true) throw Error('这项修改需要你确认后才能保存。');
    return s;
  }
  /** Variables in every scope a Tavern Helper script can write. Library scopes need no idle story. */
  helperStore(p: Revision & SnapshotWrite & { scope: string; scopeId?: unknown; messageId?: unknown; value: unknown; reviewed?: unknown }) {
    const library = ['global', 'character', 'script', 'extension'].includes(p.scope);
    if (library) {
      const s = this.get(p);
      if (!bridged(s)) throw Error('本故事没有启用酒馆助手。');
      if (p.scope === 'character' && p.scopeId !== s.cardId) throw Error('只能写入当前角色的变量。');
      const script = p.scope === 'script' && helperPackage(s, this.data, resources(s, this.data).preset, false).scripts
        .find(item => item.id === p.scopeId);
      if (p.scope === 'script' && !script) throw Error('脚本不存在或未启用。');
      const current = this.data.helperVariables;
      const defaults = p.scope === 'character' ? s.card.tavernHelperVariables : undefined;
      const helperVariables = storeLibraryVariables(current, p.scope, p.scopeId, p.value, !!defaults);
      const scope = p.scope as 'global' | 'character' | 'extension' | 'script';
      const id = scope === 'global' ? '' : String(p.scopeId).trim();
      const value = (store: typeof current) => (scope === 'global' ? store?.global : store?.[scope]?.[id])
        ?? defaults ?? (script ? script.data : undefined) ?? {};
      const old = value(current);
      // Legacy callers may initialize an empty group, never overwrite an existing value.
      if (p.baseline !== undefined || Object.keys(old).length) checkBaseline(p, variableVersion(scope, id, old));
      if (scope === 'character') {
        for (const run of this.stories) if (run.cardId === id && (run.ejsEnabled || bridged(run)))
          this.checkInitialView(run, { ...this.data, helperVariables });
      }
      this.updateLibrary({ helperVariables });
      return { stored: true, version: variableVersion(scope, id, value(helperVariables)) };
    }
    if (p.scope === 'preset') {
      const s = this.helperWrite(p, false);
      const preset = resources(s, this.data).preset;
      if (!preset) throw Error('本故事没有使用预设。');
      const variables = plainVariables(p.value, '预设变量');
      const helper = { ...(preset.extensions?.tavern_helper as Record<string, unknown> | undefined), variables };
      if (p.baseline !== undefined || Object.keys(presetVars(preset)).length) checkBaseline(p, presetVersions(preset).variables);
      const next = this.savePreset(preset, { ...preset, extensions: { ...preset.extensions, tavern_helper: helper } });
      return { stored: true, version: presetVersions(next).variables };
    }
    const s = this.helperWrite(p);
    const value = plainVariables(p.value, '助手变量');
    if (p.scope === 'chat') {
      const next = { ...s, revision: s.revision + 1, ...chatVariablesFrom(value, s) };
      this.checkInitialView(next, this.data);
      return this.save(next);
    }
    if (p.scope !== 'message') throw Error('变量作用域无效。');
    const refs = messageRefs(s);
    const ref = refs.find(r => r.id === p.messageId);
    if (!ref) throw Error('消息不存在。');
    const { stat_data, ...rest } = value;
    const vars = retainedMessageVars(s, s.floors, refs);
    if (Object.keys(rest).length) vars[ref.key] = rest;
    else delete vars[ref.key];
    if (Buffer.byteLength(JSON.stringify(vars)) > 4 * 1024 * 1024) throw Error('消息变量合计超过 4 MiB。');
    let next: Story = { ...s, revision: s.revision + 1, helperMessageVars: vars };
    if (stat_data !== undefined && (ref.part !== 'u' || s.floors[ref.floor - 1]?.userOnly)) {
      const state = checkedState(stat_data as Story['initState']);
      if (ref.part === 'opening') {
        if (s.floors.length) throw Error('已有楼层后不能改写开场时的状态。');
        next = { ...next, initState: state };
        this.checkInitialView(next, this.data);
      } else {
        const i = ref.floor - 1, floor = s.floors[i], index = floor.activeCandidate ?? 0;
        const floors = s.floors.slice();
        if (floor.userOnly) floors[i] = { ...floor, state, userState: true };
        else {
          const candidates = candidatesOf(floor).slice();
          candidates[index] = { ...candidates[index], state };
          floors[i] = activateCandidate(floor, candidates, index);
        }
        next = { ...next, floors };
        this.syncPlayerStates(next, i + 1);
      }
    }
    return this.save(next);
  }
  /** One message operation, as SillyTavern counts messages; see applyMessageOp. */
  helperMessages(p: Revision & { change: unknown; reviewed?: unknown }) {
    const s = this.helperWrite(p);
    const greetings = 1 + (s.card.alternateGreetings?.length ?? 0);
    const edit = applyMessageOp(s, p.change as MessageOp, greetings, raw => narrative(raw));
    if (edit.greetingIndex !== undefined) return this.configure({ id: s.id, revision: s.revision, greetingIndex: edit.greetingIndex });
    if (edit.floors === s.floors) return s;
    const vars = retainedMessageVars(s, edit.floors);
    const next = { ...s, revision: s.revision + 1, floors: edit.floors, bindings: {}, helperMessageVars: vars };
    if (jsonBytes(next) > 64 * 1024 * 1024) throw Error('存档过大。');
    const op = p.change as MessageOp;
    const switching = op.op === 'set' && op.swipeId !== undefined && op.message === undefined && op.swipes === undefined;
    return this.saveFloors(next, edit.unchanged, switching);
  }
  private helperBook(s: Story, name: unknown) {
    if (typeof name !== 'string' || !name.trim()) throw Error('请指定世界书名称。');
    const embedded = s.card.embeddedLorebook;
    if (embedded && embedded.name === name) return { embedded: true as const, book: embedded };
    const book = this.data.lorebooks.find(b => b.name === name);
    if (!book) throw Error('世界书不存在：' + name.slice(0, 80));
    return { embedded: false as const, book };
  }
  async helperWorldbook(p: Revision & SnapshotWrite & { op: string; name?: unknown; entries?: unknown; primary?: unknown;
    additional?: unknown; reviewed?: unknown }) {
    const entriesOf = (raw: unknown, old: Lorebook['entries']) => {
      if (!Array.isArray(raw) || raw.length > 5000) throw Error('世界书条目必须是不超过 5000 条的列表。');
      const byUid = new Map(old.map(e => [String(e.uid), e]));
      const seen = new Set<string>();
      return raw.map(item => {
        const uid = item && typeof item === 'object' && 'uid' in item ? String((item as { uid: unknown }).uid) : '';
        const entry = loreEntryFrom(item, uid && !seen.has(uid) ? byUid.get(uid) : undefined);
        if (seen.has(entry.uid)) entry.uid = randomUUID();
        seen.add(entry.uid);
        return entry;
      });
    };
    if (p.op === 'bind') {
      const s = this.helperWrite(p);
      const additional = Array.isArray(p.additional) ? p.additional : [];
      if (additional.length > 64) throw Error('最多绑定 64 本世界书。');
      const ids = [...new Set(additional.map(name => {
        const book = this.data.lorebooks.find(b => b.name === name);
        if (!book) throw Error('世界书不存在：' + String(name).slice(0, 80));
        return book.id;
      }))];
      const embedded = p.primary === undefined ? s.embeddedLorebookEnabled
        : p.primary !== null && p.primary === s.card.embeddedLorebook?.name;
      // The chat worldbook is bound separately (getChatWorldbookName), so rebinding the others keeps it.
      const chat = s.helperChatLorebookId && s.lorebookIds.includes(s.helperChatLorebookId) ? s.helperChatLorebookId : undefined;
      const lorebookIds = chat ? [...ids.filter(id => id !== chat), chat] : ids;
      return this.configure({ id: s.id, revision: s.revision, lorebookIds, embeddedLorebookEnabled: embedded });
    }
    if (p.op === 'replace' || p.op === 'append') {
      const s = this.helperWrite(p, false);
      const { embedded, book } = this.helperBook(s, p.name);
      const append = p.op === 'append';
      const blind = append && p.baseline === undefined;
      if (!blind) checkBaseline(p, bookVersion(book, embedded ? s.id : ''));
      if (append && embedded && this.data.lorebooks.some(b => b.id === s.helperChatLorebookId && b.name === p.name))
        throw Error('聊天世界书与内置世界书同名，请先改名再追加。');
      const entries = entriesOf(p.entries, append ? [] : book.entries);
      if (append) {
        if (entries.length + book.entries.length > 5000) throw Error('世界书条目不能超过 5000 条。');
        const used = new Set(book.entries.map(e => String(e.uid)));
        for (const entry of entries) {
          if (blind || used.has(entry.uid)) entry.uid = randomUUID();
          used.add(entry.uid);
        }
      }
      const next = { ...book, entries: append ? book.entries.concat(entries) : entries };
      const result = { stored: true, ...(!blind && { version: bookVersion(next, embedded ? s.id : '') }),
        ...(append && { uids: entries.map(e => e.uid) }) };
      checkSize(next, '世界书');
      if (embedded) return { ...result, view: await this.saveCard(this.helperWrite(p), { ...s.card, embeddedLorebook: next }) };
      this.updateLibrary({ lorebooks: this.data.lorebooks.map(b => b === book ? next : b) });
      return result;
    }
    if (p.op === 'create') {
      this.helperWrite(p, false);
      const name = editors.bookName(String(p.name ?? ''));
      if (this.data.lorebooks.some(b => b.name === name)) throw Error('已有同名世界书。');
      const book = parseLorebookJson({}, name, randomUUID());
      book.name = name;
      const next = { ...book, entries: entriesOf(p.entries ?? [], []) };
      checkSize(next, '世界书');
      this.updateLibrary({ lorebooks: [...this.data.lorebooks, next] });
      return { stored: true, version: bookVersion(next), name };
    }
    if (p.op === 'delete') {
      const s = this.helperWrite(p, false);
      const { embedded, book } = this.helperBook(s, p.name);
      if (embedded) throw Error('角色卡内置世界书不能删除。');
      checkBaseline(p, bookVersion(book));
      this.deleteLorebook({ id: book.id });
      return { stored: true };
    }
    throw Error('世界书操作无效。');
  }
  helperPreset(p: Revision & SnapshotWrite & { op: string; name?: unknown; newName?: unknown; preset?: unknown; reviewed?: unknown }) {
    const s = p.op === 'load' ? this.helperWrite(p) : this.helperWrite(p, false);
    const named = (name: unknown) => {
      const preset = name === 'in_use' ? resources(s, this.data).preset : this.data.presets.find(x => x.name === name);
      if (!preset) throw Error('预设不存在：' + String(name).slice(0, 80));
      return preset;
    };
    const build = (raw: unknown, old?: Preset): Preset => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('预设内容无效。');
      const v = raw as { prompts?: unknown; prompts_unused?: unknown; settings?: unknown };
      const previous = new Map((old?.prompts ?? []).map(x => [x.identifier, x]));
      const list = (items: unknown, unused: boolean) => {
        if (items === undefined) return [];
        if (!Array.isArray(items) || items.length > 2000) throw Error('预设条目必须是列表。');
        return items.map(item => {
          const id = item && typeof item === 'object' ? String((item as { id?: unknown; identifier?: unknown }).id
            ?? (item as { identifier?: unknown }).identifier ?? '') : '';
          const prompt = presetPromptFrom(item, previous.get(id));
          return unused ? { ...prompt, unused: true } : { ...prompt, unused: undefined };
        });
      };
      const prompts = v.prompts === undefined && old ? old.prompts : [...list(v.prompts, false), ...list(v.prompts_unused, true)];
      const samplingMeta = v.settings === undefined ? old?.samplingMeta ?? {} : plainVariables(v.settings, '预设参数');
      return { ...(old ?? { id: randomUUID(), name: '', regexScripts: [], importedAt: new Date().toISOString() }),
        prompts: prompts.map(x => (x.unused ? x : (({ unused, ...rest }) => rest)(x)) as Preset['prompts'][number]), samplingMeta } as Preset;
    };
    if (p.op === 'replace') {
      const preset = named(p.name ?? 'in_use');
      checkBaseline(p, presetVersions(preset).body);
      const next = this.savePreset(preset, build(p.preset, preset));
      return { stored: true, version: presetVersions(next).body };
    }
    if (p.op === 'create') {
      const name = typeof p.name === 'string' ? [...p.name.trim()].slice(0, 120).join('') : '';
      if (!name || name === 'in_use' || this.data.presets.some(x => x.name === name)) throw Error('预设名无效或已存在。');
      const preset = { ...build(p.preset ?? { prompts: [] }), name };
      checkSize(preset, '预设');
      this.updateLibrary({ presets: [...this.data.presets, preset] });
      return { stored: true, name, versions: presetVersions(preset) };
    }
    if (p.op === 'delete') {
      const preset = named(p.name);
      const { body, variables, regex } = presetVersions(preset);
      checkBaseline(p, [body, variables, regex].join('.'));
      this.deletePreset({ id: preset.id });
      return { stored: true };
    }
    if (p.op === 'load') return this.configure({ id: s.id, revision: s.revision, presetId: named(p.name).id });
    if (p.op === 'rename') {
      const preset = named(p.name);
      const name = typeof p.newName === 'string' ? [...p.newName.trim()].slice(0, 120).join('') : '';
      if (!name || name === 'in_use' || this.data.presets.some(x => x !== preset && x.name === name)) throw Error('预设名无效或已存在。');
      checkBaseline(p, presetVersions(preset).body);
      const next = this.savePreset(preset, { ...preset, name });
      return { stored: true, version: presetVersions(next).body, name };
    }
    throw Error('预设操作无效。');
  }
  /** Tavern Helper writes beyond one story's messages and variables: the chat and global worldbooks, regexes,
   *  the current character, personas, script trees and raw imports. Checked like the other helper writes. */
  async helperLibrary(p: Revision & SnapshotWrite & { op: string; reviewed?: unknown } & Record<string, unknown>) {
    const text = (value: unknown, label: string, max = 120) => {
      const out = typeof value === 'string' ? [...value.trim()].slice(0, max).join('') : '';
      if (!out) throw Error('请提供' + label + '。');
      return out;
    };
    const bookNamed = (name: unknown) => {
      const book = this.data.lorebooks.find(b => b.name === name);
      if (!book) throw Error('世界书不存在：' + String(name).slice(0, 80));
      return book;
    };
    switch (p.op) {
      case 'chatBook': {
        // SillyTavern's chat lorebook: one library worldbook bound to this playthrough only.
        const s = this.helperWrite(p);
        const current = this.data.lorebooks.find(b => b.id === s.helperChatLorebookId);
        let book: Lorebook | undefined;
        if (p.create === true) {
          if (current) return { name: current.name, created: false };
          const base = editors.bookName(typeof p.name === 'string' && p.name.trim() ? p.name
            : `${s.card.name} · ${s.playthroughName}`);
          let name = base;
          for (let n = 2; s.card.embeddedLorebook?.name === name || this.data.lorebooks.some(b => b.name === name); n++) name = `${base} ${n}`;
          book = { ...parseLorebookJson({}, name, randomUUID()), name };
          this.updateLibrary({ lorebooks: [...this.data.lorebooks, book] });
        } else if (p.name !== null) book = bookNamed(p.name);
        const kept = s.lorebookIds.filter(id => id !== current?.id);
        const lorebookIds = book ? [...kept.filter(id => id !== book!.id), book.id] : kept;
        let story: Story;
        try {
          story = this.configure({ id: s.id, revision: s.revision, lorebookIds }, { id: book?.id });
        } catch (error) {
          // A new book the story could not take is not left behind in the library.
          if (p.create === true && book) {
            const made = book;
            this.updateLibrary({ lorebooks: this.data.lorebooks.filter(b => b !== made) });
          }
          throw error;
        }
        return { name: book?.name ?? null, created: p.create === true, ...(p.create === true && book && { version: bookVersion(book) }), view: this.view(story) };
      }
      case 'globalBooks': {
        this.helperWrite(p, false);
        if (!Array.isArray(p.names) || p.names.length > 64) throw Error('全局世界书列表无效。');
        const globalLorebookIds = [...new Set(p.names.map(name => bookNamed(name).id))];
        this.updateLibrary({ globalLorebookIds });
        return { stored: true };
      }
      case 'loreSettings': {
        const s = this.helperWrite(p);
        const settings = p.settings && typeof p.settings === 'object' ? p.settings as Record<string, unknown> : {};
        const change: Configuration = { id: s.id, revision: s.revision };
        if (typeof settings.recursive === 'boolean') change.loreRecursion = settings.recursive;
        if (typeof settings.match_whole_words === 'boolean') change.loreWholeWords = settings.match_whole_words;
        let globalLorebookIds: string[] | undefined;
        if (Array.isArray(settings.selected_global_lorebooks)) {
          if (settings.selected_global_lorebooks.length > 64) throw Error('全局世界书列表无效。');
          globalLorebookIds = [...new Set(settings.selected_global_lorebooks.map(name => bookNamed(name).id))];
        }
        // The story's own settings first: if they fail, the library is left as it was.
        const story = change.loreRecursion === undefined && change.loreWholeWords === undefined ? this.get(s) : this.configure(change);
        if (globalLorebookIds) this.updateLibrary({ globalLorebookIds });
        return story;
      }
      case 'regex': {
        // replaceTavernRegexes(): the whole list of one kind, in Tavern Helper's shape.
        const raw = Array.isArray(p.regexes) ? p.regexes : null;
        if (!raw || raw.length > 500) throw Error('正则必须是不超过 500 条的列表。');
        const used = new Set<string>();
        const rules = (raw.length ? parseRegexImportJson(raw) : []).map(r => {
          const id = r.id?.trim() && !used.has(r.id) ? r.id : randomUUID();
          used.add(id);
          return { ...r, id };
        });
        if (p.type === 'global') {
          this.helperWrite(p, false);
          checkBaseline(p, regexVersion('global', this.data.regexScripts));
          this.saveRegexLibrary(rules);
          return { stored: true, version: regexVersion('global', rules) };
        }
        if (p.type === 'preset') {
          const s = this.helperWrite(p, false);
          const preset = resources(s, this.data).preset;
          if (!preset) throw Error('本故事没有使用预设。');
          checkBaseline(p, regexVersion(preset.id, preset.regexScripts));
          this.savePreset(preset, { ...preset, regexScripts: rules });
          return { stored: true, version: regexVersion(preset.id, rules) };
        }
        if (p.type !== 'character') throw Error('正则类型无效。');
        const s = this.helperWrite(p);
        checkBaseline(p, regexVersion(s.id, s.card.regexScripts));
        return { stored: true, version: regexVersion(s.id, rules), view: await this.saveCard(s, { ...s.card, regexScripts: rules }) };
      }
      case 'character': {
        // The current character only: SillyTavern's other characters are other stories here.
        const s = this.helperWrite(p);
        return { stored: true, view: await this.saveCard(s, editors.patchCard(s.card, p.patch)) };
      }
      case 'createCharacter': {
        // A new card becomes a new story. The reader's current story stays as it is.
        this.helperWrite(p, false);
        const json = typeof p.json === 'string' ? p.json : undefined;
        const png = typeof p.png === 'string' ? p.png : undefined;
        if (!json === !png) throw Error('请提供一张角色卡。');
        // As with presets, a card that arrives through a script brings no scripts of its own.
        const view = await this.createForHost({ json, png }, false, false);
        return { stored: true, name: (view as { card?: { name?: string } }).card?.name ?? '' };
      }
      case 'persona': {
        this.helperWrite(p, false);
        let old: Persona | undefined;
        if (p.personaId !== undefined) {
          if (typeof p.personaId !== 'string') throw Error('人设编号无效。');
          old = byId(this.data.personas, p.personaId, '人设');
        } else {
          const name = playerName(typeof p.name === 'string' ? p.name : '');
          const matches = this.data.personas.filter(x => x.name === name);
          if (matches.length > 1) throw Error('存在同名人设，请使用人设编号。');
          old = matches[0];
        }
        if (p.createOnly === true && old) throw Error('已有同名人设。');
        if (p.remove === true) {
          if (!old) throw Error('人设不存在。');
          this.deletePersona({ id: old.id });
          return { stored: true, view: this.view(this.get(p)) };
        }
        const description = typeof p.description === 'string' ? p.description : old?.description ?? '';
        const persona = this.savePersona({ id: old?.id, name: typeof p.name === 'string' ? p.name : old?.name ?? '', description });
        return { stored: true, id: persona.id, view: this.view(this.get(p)) };
      }
      case 'scripts': {
        // A script that installs scripts can widen its own reach, so this always waits for the player.
        if (p.reviewed !== true) throw Error('改写脚本库需要你确认后才能保存。');
        const raw = Array.isArray(p.scripts) ? p.scripts : null;
        if (!raw || raw.length > 200) throw Error('脚本必须是不超过 200 项的列表。');
        const flat: unknown[] = [];
        const walk = (items: unknown[], depth: number) => {
          for (const item of items) {
            const folder = item && typeof item === 'object' && (item as { type?: unknown }).type === 'folder';
            if (folder && depth < 4) walk(Array.isArray((item as { scripts?: unknown }).scripts)
              ? (item as { scripts: unknown[] }).scripts : [], depth + 1);
            else if (!folder) flat.push(item);
          }
        };
        walk(raw, 0);
        if (flat.length > 200) throw Error('脚本超过 200 个。');
        const scripts = withHelperScriptIds<TavernHelperScript>(flat.map(item => {
          const v = item && typeof item === 'object' ? item as Record<string, unknown> : {};
          const base = helperInput.parse({ id: typeof v.id === 'string' && v.id ? v.id : undefined,
            name: v.name, content: v.content ?? '', info: typeof v.info === 'string' ? v.info : undefined,
            enabled: v.enabled === true });
          const button = v.button && typeof v.button === 'object' ? v.button as { enabled?: unknown; buttons?: unknown } : null;
          const data = v.data && typeof v.data === 'object' && !Array.isArray(v.data) ? plainVariables(v.data, '脚本数据') : undefined;
          return { ...base, enabled: base.enabled === true,
            ...(button && { button: { enabled: button.enabled !== false, buttons: normalizeScriptButtons(button.buttons) } }),
            ...(data && { data }) };
        }));
        if (p.type === 'global') {
          this.helperWrite(p, false);
          this.updateLibrary({ helperScripts: scripts });
          return { stored: true };
        }
        if (p.type === 'preset') {
          const s = this.helperWrite(p, false);
          const preset = resources(s, this.data).preset;
          if (!preset) throw Error('本故事没有使用预设。');
          this.savePreset(preset, { ...preset, tavernHelperScripts: scripts });
          return { stored: true };
        }
        if (p.type !== 'character') throw Error('脚本类型无效。');
        const s = this.helperWrite(p);
        return { stored: true, view: await this.saveCard(s, { ...s.card, tavernHelperScripts: scripts }) };
      }
      case 'import': {
        const content = typeof p.content === 'string' ? p.content : '';
        if (!content || Buffer.byteLength(content) > IPC_LIMIT - 64 * 1024) throw Error('导入内容为空或过大。');
        const name = typeof p.name === 'string' ? p.name.replace(/\.(json|jsonl|png)$/i, '').trim() : undefined;
        if (p.kind === 'chat') {
          const s = this.helperWrite(p);
          this.importChat({ id: s.id, revision: s.revision, jsonl: content, playthroughName: name || undefined });
          return { stored: true };
        }
        this.helperWrite(p, false);
        if (p.kind === 'preset') {
          if (name && this.data.presets.some(x => x.name === name)) throw Error('已有同名预设。');
          // Scripts in an imported preset would run on the player's say-so only: they stay out.
          this.importPreset({ json: content, name }, false);
        } else if (p.kind === 'worldbook') {
          if (name && this.data.lorebooks.some(x => x.name === name)) throw Error('已有同名世界书。');
          this.importLorebook({ json: content, name });
        } else if (p.kind === 'regex') this.importRegex({ json: content });
        else throw Error('导入类型无效。');
        return { stored: true };
      }
      default:
        throw Error('助手操作无效。');
    }
  }
  /**
   * getChatHistoryBrief() / getChatHistoryDetail(): the current card's other playthroughs, which are its
   * chat files here. Read-only, and only for the card the story plays: other cards' chats stay out.
   */
  helperChatHistory(p: Ref & { op?: unknown; name?: unknown; files?: unknown }) {
    const s = this.get(p);
    if (!bridged(s)) throw Error('本故事没有启用酒馆助手。');
    if (p.name !== undefined && p.name !== 'current' && p.name !== s.card.name) return null;
    const stories = this.stories.filter(x => x.cardId === s.cardId);
    const counts = new Map<string, number>();
    for (const x of stories) counts.set(x.playthroughName, (counts.get(x.playthroughName) ?? 0) + 1);
    // A file name per playthrough; two playthroughs with one name are told apart by their id.
    const fileName = (x: Story) => counts.get(x.playthroughName)! > 1 ? `${x.playthroughName} · ${x.id.slice(0, 8)}` : x.playthroughName;
    if (p.op === 'brief') {
      return stories.map(x => {
        const last = x.floors.at(-1);
        const text = last?.userOnly ? last.input : last?.text ?? '';
        return { file_name: fileName(x), file_id: x.id, char_name: x.card.name, ch_name: x.card.name, avatar_url: null,
          chat_items: this.chatLines(x),
          file_size: jsonBytes(x.floors), mes: [...text].slice(0, 200).join(''),
          last_mes: last?.startedAt !== undefined ? new Date(last.startedAt).toISOString() : null, current: x.id === s.id };
      });
    }
    if (p.op !== 'detail') throw Error('聊天记录操作无效。');
    if (!Array.isArray(p.files) || p.files.length > 1000) throw Error('聊天记录列表无效。');
    // Like getChatsFromFiles: unknown files are skipped, and the answer stops at the IPC budget.
    const out: Record<string, unknown[]> = {};
    let bytes = 0;
    for (const file of p.files) {
      const story = stories.find(x => x.id === file) ?? stories.find(x => fileName(x) === file);
      if (!story || Object.hasOwn(out, fileName(story))) continue;
      // SillyTavern's chat lines without the metadata header, as getChatsFromFiles returns them.
      const text = this.exportFile(story, 'jsonl').text;
      bytes += Buffer.byteLength(text);
      if (bytes > IPC_LIMIT - 64 * 1024) throw Error('所选聊天记录太大，请少选几个。');
      out[fileName(story)] = text.trim().split('\n').slice(1).map(line => JSON.parse(line));
    }
    return out;
  }
  /** EjsTemplate.evaltemplate(): renders in the story's own sandbox with its latest state. Read-only. */
  async helperEjs(p: Ref & { template: unknown; context?: unknown; checkSyntax?: boolean }) {
    const s = this.get(p);
    if (!bridged(s)) throw Error('本故事没有启用酒馆助手。');
    if (typeof p.template !== 'string' || Buffer.byteLength(p.template) > 1024 * 1024) throw Error('模板超过 1 MiB。');
    if (p.checkSyntax === true) return { text: await renderHostEjs(p.template, { checkSyntax: true, vars: {}, statData: {} }) };
    const extra = p.context && typeof p.context === 'object' && !Array.isArray(p.context)
      ? plainVariables(p.context, '模板变量') : {};
    const statData = (s.floors.at(-1)?.state ?? s.initState) as Record<string, unknown>;
    // The sandbox reads its variables as strings, like chat variables: context values join them, through getvar().
    const vars = Object.fromEntries(Object.entries({ ...s.chatVariables, ...extra })
      .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
    const { books, preset } = resources(s, this.data);
    const lorebooks = s.embeddedLorebookEnabled && s.card.embeddedLorebook ? [s.card.embeddedLorebook, ...books] : books;
    return { text: await renderHostEjs(p.template, { statData: structuredClone(statData), vars, card: s.card, character: characterVariables(s, this.data), lorebooks, userName: s.player,
      extra, initial: initialVariables(templateBooks(lorebooks)), presets: preset?.prompts,
      messages: s.floors.filter(f => !f.hidden).slice(-256).flatMap(floorParts),
      jsonKeys: [...(s.helperJsonKeys ?? []), ...Object.keys(extra).filter(k => typeof extra[k] !== 'string')] }) };
  }
  /** generate() / generateRaw(): one request through the story's background executor. */
  async helperGenerate(p: Revision & { messages: unknown; request: unknown; claim?: unknown }) {
    const run = rpcRunner(this.run), s = this.idle(p);
    if (!bridged(s)) throw Error('本故事没有启用酒馆助手。');
    if (!helperAccessOf(s.helperAccess).generate) throw Error('本故事没有允许脚本发起生成，请在「本故事」的酒馆助手权限里打开。');
    if (typeof p.request !== 'string' || !/^[\w.:-]{1,80}$/.test(p.request)) throw Error('生成请求编号无效。');
    if (p.claim !== undefined && (typeof p.claim !== 'string' || !/^[a-f0-9]{32}$/.test(p.claim)))
      throw Error('生成领取凭证无效。');
    const messages: ChatPart[] = chatParts(p.messages);
    const prompt = generationTask(messages);
    if (Buffer.byteLength(prompt) > REPLY_LIMIT) throw Error('生成请求超过 256 KiB，请精简。');
    let delegate: Delegate | undefined;
    if (s.backgroundExecutor !== 'external_api') {
      const director = this.data.director;
      if (!director) throw Error('请先启动或绑定酒馆导演会话。');
      const h = director.harness, saved = s.writerModels[h], shared = this.data.writerDefaults[h];
      const config = saved?.model || saved?.thinking ? saved : shared;
      delegate = { harness: h, model: config?.model, thinking: config?.thinking };
    }
    return this.dispatchBackground(s, 'helper_gen', '酒馆助手生成', { prompt, messages },
      { helperRequest: p.request, ...(typeof p.claim === 'string' && {
        helperClaimHash: createHash('sha256').update(p.claim).digest('hex'),
      }) }, run, delegate);
  }
  helperGenerateResult(p: Ref & { key: unknown; claim?: unknown }) {
    const hit = typeof p.key === 'string' ? this.helperResults.get(p.key) : undefined;
    if (!hit || hit.id !== p.id || (hit.claimHash && (typeof p.claim !== 'string' || p.claim.length !== 32 ||
        createHash('sha256').update(p.claim).digest('hex') !== hit.claimHash))) throw Error('生成结果已取走或已过期。');
    this.helperResults.delete(p.key as string);
    return { request: hit.request, text: hit.text };
  }
  getCard(p: Ref) { return editors.cardDetail(this.get(p).card); }
  getEmbedded(p: Ref) { return { ...lorebookDetail(embeddedBook(this.get(p))), id: 'embedded' }; }
  async editCard(p: Revision & { patch: unknown }) {
    const s = this.idle(p);
    const card = editors.patchCard(s.card, p.patch);
    return { view: await this.saveCard(s, card), card: editors.cardDetail(card) };
  }
  async editEmbedded(p: Revision & editors.EntryChange, op: 'save' | 'toggle' | 'delete') {
    const s = this.idle(p);
    const embeddedLorebook = editors.editBook(embeddedBook(s), op, p);
    const view = await this.saveCard(s, { ...s.card, embeddedLorebook });
    return { view, lorebook: { ...lorebookDetail(embeddedLorebook), id: 'embedded' } };
  }
  private async saveCard(s: Story, card: Story['card']) {
    checkSize(card, '卡片文本');
    const next = { ...s, card, revision: s.revision + 1,
      greetingIndex: Math.min(s.greetingIndex, card.alternateGreetings?.length ?? 0) };
    await this.ensureEjsForStory(next);
    this.idle(s);
    const result = checkedResponse(this.view(this.prepare(next)));
    this.save(next);
    return result;
  }
  private newPlaythrough(s: Story, count: number, name?: string, greetingIndex = s.greetingIndex, clone?: Lorebook) {
    const used = new Set(this.stories.filter(x => x.cardId === s.cardId).map(x => x.playthroughName));
    let label = count ? '第 ' + count + ' 楼分支' : '周目 1';
    for (let n = 2; used.has(label); n++) label = '周目 ' + n;
    const floors = s.floors.slice(0, count);
    const lorebookIds = s.lorebookIds.flatMap(id => id !== s.helperChatLorebookId ? [id] : clone ? [clone.id] : []);
    const copy = structuredClone({ ...s, floors, bindings: {}, pending: undefined, lorebookIds, imageHosts: [],
      helperChatLorebookId: clone?.id, helperMessageVars: count ? retainedMessageVars(s, floors) : {} });
    return this.prepare({ ...copy, id: randomUUID(), revision: 0, greetingIndex, pendingPlotPlan: undefined,
      playthroughName: name === undefined ? label : playthroughName(name) },
      clone ? { ...this.data, lorebooks: [...this.data.lorebooks, clone] } : this.data);
  }
  private addPlaythrough<T extends object>(story: Story, details: T) {
    const response = checkedResponse({ ...details, story: this.view(story), stories: this.list([story, ...this.stories]) });
    this.save(story);
    return response;
  }
  // A new run of a chat with its own worldbook gets its own copy, so edits stay on one side.
  private chatBookClone(s: Story, tag: string): Lorebook | undefined {
    const original = s.helperChatLorebookId && this.data.lorebooks.find(b => b.id === s.helperChatLorebookId);
    if (!original) return;
    const names = new Set(this.data.lorebooks.map(b => b.name));
    if (s.card.embeddedLorebook) names.add(s.card.embeddedLorebook.name);
    for (let n = 1; ; n++) {
      const suffix = ` · ${tag} ${n}`;
      const name = [...original.name].slice(0, 120 - suffix.length).join('') + suffix;
      if (!names.has(name)) return { ...structuredClone(original), id: randomUUID(), name };
    }
  }
  // Adds a run made from another one, with its table and archive. A failure leaves none of the three.
  private addDerived(source: Story, story: Story, clone: Lorebook | undefined, after?: () => void) {
    const previous = this.data.lorebooks;
    if (clone) this.updateLibrary({ lorebooks: [...previous, clone] });
    try {
      addons.cloneTableDbState(this.dir, source, story);
      addons.cloneAnalyzerState(this.dir, source, story);
      after?.();
      return this.addPlaythrough(story, {});
    } catch (error) {
      if (clone) this.updateLibrary({ lorebooks: previous });
      addons.deleteTableDbState(this.dir, story.id);
      addons.deleteAnalyzerState(this.dir, story.id);
      throw error;
    }
  }
  branch(p: Revision & { fromFloor?: number; playthroughName?: string; replay?: boolean; copy?: boolean }) {
    const s = this.idle(p);
    if (p.copy !== undefined && flag(p.copy)) {
      if (p.fromFloor !== undefined || p.replay === true) throw Error('复制周目不能同时指定分支楼层或重演。');
      return this.copyPlaythrough(s, p.playthroughName);
    }
    const count = p.fromFloor === undefined ? 0 : inRange(p.fromFloor, 0, s.floors.length, '分支楼层');
    const clone = count ? this.chatBookClone(s, '分支') : undefined;
    // Only a blank run starts fresh: a fork or a replay continues as whoever was playing.
    const branch = this.newPlaythrough(count || p.replay === true ? s : this.asBound(s), count,
      p.playthroughName, s.greetingIndex, clone);
    if (p.replay === true && count === 0) {
      branch.initState = structuredClone(s.initState);
      if (s.helperMessageVars?.opening) branch.helperMessageVars = { opening: structuredClone(s.helperMessageVars.opening) };
      this.checkInitialView(branch, this.data);
    }
    return this.addDerived(s, branch, clone, () => {
      if (count < s.floors.length) addons.syncAddonsAfterFloorChange(this.dir, branch, this.opening(branch));
    });
  }
  /**
   * The whole playthrough again, under its own id. Nothing is prepared anew, so a run with no floors keeps
   * its state and opening. Left behind: bound sessions, work in progress, the waiting plan and the image
   * host grant, as a fork leaves them.
   */
  private copyPlaythrough(s: Story, name?: string) {
    const clone = this.chatBookClone(s, '副本');
    const { pending: _, draft: _draft, backgroundJob: _job, pendingPlotPlan: _plan, ...kept } = s;
    const used = new Set(this.stories.filter(x => x.cardId === s.cardId).map(x => x.playthroughName));
    const story: Story = structuredClone({ ...kept, id: randomUUID(), revision: 0, bindings: {}, imageHosts: [],
      playthroughName: name === undefined ? copyName(s.playthroughName, used) : playthroughName(name) });
    if (story.helperChatLorebookId) {
      story.lorebookIds = story.lorebookIds.flatMap(id =>
        id !== s.helperChatLorebookId ? [id] : clone ? [clone.id] : []);
      if (clone) story.helperChatLorebookId = clone.id;
      else delete story.helperChatLorebookId;
    }
    return this.addDerived(s, story, clone);
  }
  deleteStory(p: Ref) {
    const s = this.get(p);
    if (s.backgroundJob) throw Error('后台分析任务正在进行，请等待完成或先停止。');
    if (s.draft) throw Error(DRAFT_BLOCKED);
    if (s.pending) throw Error('请先停止或放弃当前生成，再删除周目。');
    const next = this.stories.filter(x => x !== s);
    const response = checkedResponse({ deletedId: s.id, stories: this.list(next) });
    writeJson(this.file, next);
    this.stories = next;
    this.pruneHelperTransfers();
    const character = this.data.helperVariables?.character;
    const bound = boundPersona(this.data, s.cardId);
    if ((this.data.favoriteCardIds?.includes(s.cardId) || character?.[s.cardId] || bound) && !next.some(x => x.cardId === s.cardId)) {
      const changes: Partial<Library> = { favoriteCardIds: this.data.favoriteCardIds?.filter(id => id !== s.cardId),
        ...(bound && { cardPersonas: withBinding(this.data.cardPersonas, s.cardId, null) }) };
      if (character?.[s.cardId]) {
        const { [s.cardId]: removed, ...rest } = character;
        changes.helperVariables = { ...this.data.helperVariables, character: rest };
      }
      try { this.updateLibrary(changes); }
      catch { Object.assign(this.data, changes); } // Already deleted. Startup also prunes stale ids.
    }
    addons.deleteTableDbState(this.dir, s.id);
    addons.deleteAnalyzerState(this.dir, s.id);
    this.collectImages();
    return response;
  }
  importChat(p: Revision & { jsonl: string; playthroughName?: string }, uploaded = false) {
    const maxBytes = uploaded ? editors.CHAT_LIMIT : TRANSFER_LIMIT;
    // A chunked archive may include the whole input plus the existing story and per-turn metadata.
    const archiveLimit = uploaded ? maxBytes + IPC_LIMIT : IPC_LIMIT;
    const s = this.idle(p);
    if (typeof p.jsonl !== 'string' || Buffer.byteLength(p.jsonl) > maxBytes)
      throw Error('请提供不超过 ' + maxBytes / 1024 / 1024 + ' MiB 的 JSONL 聊天记录。');
    let chat;
    try {
      chat = parseSillyTavernChatJsonl(p.jsonl, {
        greetings: [s.card.firstMessage, ...(s.card.alternateGreetings ?? [])],
        fallbackUserName: s.player, maxBytes, includeSwipes: true, restoreBookHidden: true, includeSources: true,
        includeHidden: true,
      });
    } catch {
      throw Error('无法解析聊天记录，请检查 SillyTavern JSONL 文件是否含有效消息。');
    }
    if (!chat.turns.length) throw Error('去除开场白后没有可导入的楼层。');
    // Check the opening with the imported variables. Do not inherit the source chat's type markers.
    const variables = chatVariablesFrom(plainVariables(chat.chatVariables ?? {}, '聊天变量'));
    const { pairedHistory: _, plotGoals: _goals, plotGoalsAttempt: _attempt, ...source } = s;
    const story = this.newPlaythrough(this.asBound({ ...source, ...variables }), 0, p.playthroughName, chat.greetingIndex);
    if (chat.greetingState) {
      story.initState = chat.greetingState;
      this.checkInitialView(story, this.data);
    }
    let state = story.initState;
    let bytes = jsonBytes(story);
    const harness = s.preferredHarness ?? 'claude-code';
    // A swipe without its own MVU data leaves the state as it was before this floor.
    const candidate = (swipe: ImportedSwipe, base: Story['initState']): Candidate => ({
      harness, imported: true, text: swipe.narrative, state: swipe.statData ?? base,
      ...(swipe.memorySummary && { memorySummary: swipe.memorySummary }),
      ...(swipe.thought && { reasoning: swipe.thought }),
      ...(swipe.hidden && { hidden: true as const }),
    });
    for (const turn of chat.turns) {
      const base = state;
      state = turn.statData ?? state;
      // Keep each message's own speaker: a chat may switch personas midway.
      const player = [...(turn.userName?.trim() ?? '')].slice(0, 64).join('');
      let floor: Floor = {
        key: randomUUID(), thread: '', input: turn.userMessage ?? '', turnId: turn.turnId,
        startedAt: Date.parse(turn.createdAt), ...(player && { player }), ...candidate(turn, base),
        ...(turn.userOnly && { userOnly: true, ...(turn.statData && { userState: true }) }),
      };
      if (turn.swipes) floor = activateCandidate(floor,
        turn.swipes.map((swipe, i) => i === turn.swipeIndex ? candidatesOf(floor)[0] : candidate(swipe, base)),
        turn.swipeIndex!);
      // Account for repeated MVU snapshots before building a potentially huge archive.
      bytes += jsonBytes(floor) + (story.floors.length ? 1 : 0);
      if (bytes > archiveLimit) throw Error('导入楼层或整本存档超过 ' + archiveLimit / 1024 / 1024 + ' MiB。');
      story.floors.push(floor);
    }
    // A message the file left unnamed was read as the source story's, binding or not.
    if (story.player !== s.player) story.floors = signFloors(story.floors, s.player);
    const rows = chat.sources;
    if (rows && chat.greetingIndex !== undefined && !chat.skippedInvalidLines && !chat.skippedSystemCount) {
      const template = openingTemplate(s.card, chat.greetingIndex);
      const first = rows.opening?.name;
      attachHistory(story, importPairedHistory(rows, story.floors, chat.greetingIndex, template,
        greetingForms(template, { char: chat.characterName ?? (typeof first === 'string' ? first : undefined),
          user: chat.userName ?? s.player })), archiveLimit - bytes);
    }
    return this.addPlaythrough(story, { importedFloors: story.floors.length,
      skippedLines: chat.skippedInvalidLines + chat.skippedSystemCount,
      ...(carriesChapters(rows?.metadata) && !story.pairedHistory && { chaptersDropped: true }) });
  }
  importArchive(p: Revision & { json: string; playthroughName?: string }, uploaded = false) {
    const maxBytes = uploaded ? editors.CHAT_LIMIT : TRANSFER_LIMIT;
    const s = this.idle(p);
    if (typeof p.json !== 'string' || Buffer.byteLength(p.json) > maxBytes)
      throw Error('请提供不超过 ' + maxBytes / 1024 / 1024 + ' MiB 的存档文件。');
    const restored = parseArchive(p.json);
    if (!restored.floors.length) throw Error('存档里没有楼层。');
    const greetings = 1 + (s.card.alternateGreetings?.length ?? 0);
    const greeting = restored.greetingIndex !== undefined && restored.greetingIndex < greetings
      ? restored.greetingIndex : s.greetingIndex;
    const { pairedHistory: _, plotGoals: _goals, plotGoalsAttempt: _attempt, ...source } = s;
    const story = this.newPlaythrough(this.asBound(source), 0, p.playthroughName, greeting);
    if (restored.initState) story.initState = restored.initState;
    story.chatVariables = restored.chatVariables ?? {};
    story.helperJsonKeys = restored.helperJsonKeys ?? [];
    story.floors = story.player === s.player ? restored.floors : signFloors(restored.floors, s.player);
    this.syncPlayerStates(story, 0);
    const limit = uploaded ? maxBytes + IPC_LIMIT : IPC_LIMIT;
    const bytes = jsonBytes(story);
    if (bytes > limit) throw Error('还原后的存档超过 ' + limit / 1024 / 1024 + ' MiB。');
    attachHistory(story, restored.pairedHistory, limit - bytes);
    attachGoals(story, restored.plotGoals, limit - jsonBytes(story));
    // An archive of another card still restores; the reader says whose it was.
    return this.addPlaythrough(story, { importedFloors: story.floors.length,
      ...(restored.cardName && restored.cardName !== s.card.name && { archiveCardName: restored.cardName }) });
  }
  // As many messages as the SillyTavern export holds: the opening, then each input and reply.
  private chatLines(s: Story) {
    let opening = 0;
    try {
      const { persona, books } = resources(s, this.data);
      opening = renderOpening(s, persona, books, characterVariables(s, this.data)).trim() ? 1 : 0;
    } catch { /* one playthrough's broken opening must not break the whole list */ }
    return opening + s.floors.reduce((n, f) => n + floorMessages(f), 0);
  }
  private exportFile(s: Story, format: 'archive' | 'jsonl') {
    const { persona, books } = resources(s, this.data);
    const opening = renderOpening(s, persona, books, characterVariables(s, this.data));
    const base = (s.card.name + '-' + s.playthroughName).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
    return format === 'jsonl'
      ? { filename: base + '.jsonl', text: stChatJsonl(s, opening) }
      : { filename: base + '.json', text: archiveJson(s, { opening,
        floors: s.floors.map(f => f.userOnly ? f : { ...f, candidates: candidatesOf(f), activeCandidate: f.activeCandidate ?? 0 }) }) };
  }
  // Single-shot export for archives that fit one Host message; exportBegin has no such ceiling.
  exportStory(p: Ref) {
    const { filename, text: json } = this.exportFile(this.get(p), 'archive');
    const bytes = Buffer.byteLength(json);
    if (bytes > TRANSFER_LIMIT) throw Error('导出存档超过 1.5 MiB，请改用分片导出。');
    return checkedResponse({ filename, json, bytes });
  }
  exportBegin(p: Ref & { format?: unknown }) {
    if (p.format !== undefined && p.format !== 'archive' && p.format !== 'jsonl') throw Error('导出格式无效。');
    const { filename, text } = this.exportFile(this.get(p), p.format ?? 'archive');
    return this.downloads.begin(text, filename);
  }
  preview(p:Selection) { return this.previewPrompt(p).composed.prompt; }
  // The prompt a send would make, plus what became of each floor, lore entry and preset entry.
  previewDetail(p:Selection) {
    const { s, composed } = this.previewPrompt(p, true);
    const breakdown = composed.breakdown!;
    const role = this.inlineRole(s, p, composed.summarySource);
    if (role) addSegment(breakdown.tokens, 'role', role);
    // Over the IPC limit the texts go and the numbers stay.
    const fits = (value: unknown) => jsonBytes(value) < IPC_LIMIT;
    if (fits(composed)) return composed;
    const lean = { ...composed, breakdown: withoutSlotTexts(breakdown) };
    if (fits(lean)) return lean;
    const { parts: _parts, ...rest } = lean;
    if (fits(rest)) return { ...rest, parts: [] as typeof composed.parts };
    const { breakdown: _breakdown, ...bare } = composed;
    return bare;
  }
  private previewPrompt(p: Selection, explain = false) {
    const s = this.idle(p);
    return { s, composed: composePrompt(s, p.input, this.data,
      { ...this.memory(s, p.input), ...this.writerBudget(s, p), explain }) };
  }
  // The role text a send would write in front of the prompt. Dispatch reports a bad role itself.
  private inlineRole(s: Story, p: Dispatch, source: SummarySource) {
    const inline = p.harness === GEMINI_APP || p.harness === EXTERNAL_API;
    if (!inline && !(p.dispatchMode === 'director' || (!p.thread && s.dispatchMode === 'director'))) return '';
    try {
      const writerRole = writerSlug(p.writerRole ?? s.writerRole ?? 'story-writer');
      if (!inline && (p.directorMode ?? s.directorMode ?? 'thread') !== 'subagent' &&
          !inlinesRole(writerRole, source)) return '';
      return this.writerInstructions(writerRole, source);
    } catch { return ''; }
  }
  // A director's writer starts fresh every turn, so its history fills what the task file allows, less
  // the role instructions that may be written in front of it. A bound thread keeps the short window.
  private writerBudget(s: Story, p: Dispatch) {
    // Gemini and the external API start fresh every turn in either dispatch mode, with the role inline.
    const gemini = p.harness === GEMINI_APP, fresh = gemini || p.harness === EXTERNAL_API;
    if (!fresh && !(p.dispatchMode === 'director' || (!p.thread && s.dispatchMode === 'director'))) return {};
    const inline = fresh || (p.directorMode ?? s.directorMode) === 'subagent';
    const writerRole = p.writerRole ?? s.writerRole ?? 'story-writer';
    let reserve = gemini ? GEMINI_MESSAGE_RESERVE : 0;
    if (inline || writerRole === 'story-writer') {
      try { reserve += Buffer.byteLength(dispatchRoleInstructions(writerRole, this.codexhostDir)) + 2; }
      catch { /* The dispatch reports a missing role itself, where it needs one. */ }
    }
    return { fillHistory: true, byteLimit: REPLY_LIMIT - reserve };
  }
  async bind(p:Selection) {
    const run = rpcRunner(this.run);
    const s=this.idle(p), h=threadTarget(p.harness);
    const thread = localThreadId(p.thread);
    const reply=await run(['thread','read',thread,'--view','messages','--from','1','--to','1']);
    check(reply,h,thread);
    const users = reply.turns?.[0]?.messages.filter(m => m.role === 'user');
    if (reply.totalTurns!==1 || reply.status!=='completed' || !reply.turn?.turnId ||
      users?.length !== 1 || users[0].text !== SETUP) throw Error('请使用仅含指定启动语的全新专用会话。');
    if (this.get(p)!==s || this.stories.some(x=>x.id!==s.id && Object.values(x.bindings).some(b=>b.thread===thread)))
      throw Error('存档已变更或此线程已绑定其他存档。');
    return this.save({...s,bindings:{...s.bindings,[h]:{thread,cursor:reply.turn.turnId}}});
  }
  start(p: Selection) { return this.dispatch(p, 'append'); }
  regenerate(p: Dispatch) { return this.dispatch(p, 'regenerate'); }
  private async composeTurn(s: Story, input: string, retry: boolean,
    budget: { fillHistory?: boolean; byteLimit?: number } = {}, override?: unknown) {
    const historyFloors = retry ? s.floors.slice(0, -1) : s.floors;
    await this.ensureEjsForStory(s);
    // A pending plan belongs to the next action, including when a reroll repeats its text.
    const memory = this.memory(s, retry ? undefined : input);
    // Only rewind the private copy used to compose. A cancelled retry leaves the active reply intact.
    if (retry && memory.tableDbState)
      addons.tableForPrefix(memory.tableDbState, addons.currentStoryOrdinal(s, this.opening(s)) - 1);
    const composed = composePrompt(s, input, this.data, {
      ...memory, ...budget, historyFloors, baseState: historyFloors.at(-1)?.state ?? s.initState,
    });
    if (override !== undefined) {
      if (!bridged(s) || !helperAccessOf(s.helperAccess).requestHook) throw Error('本故事没有允许脚本改写请求。');
      Object.assign(composed, promptFromParts(s, chatParts(override, 512 * 1024), budget.byteLimit));
    }
    return composed;
  }
  // The managed writer's static rule would ask for a second summary beside the table's or the preset's.
  // A custom role is the user's own text and stays as written.
  private writerInstructions(writerRole: string, source: SummarySource) {
    const instructions = dispatchRoleInstructions(writerRole, this.codexhostDir);
    return inlinesRole(writerRole, source)
      ? instructions.replace('、<memory_summary>本楼摘要</memory_summary>', '') : instructions;
  }
  /** The turn's request as role-tagged parts, before it is sent: what a request hook may rewrite. */
  async helperRequest(p: Dispatch & { regenerate?: boolean }) {
    const s = this.idle(p);
    const access = helperAccessOf(s.helperAccess);
    if (!bridged(s) || !(access.requestHook || access.generate)) throw Error('本故事没有允许脚本读取请求。');
    const retry = p.regenerate === true;
    if (retry && (!s.floors.length || s.floors.at(-1)?.userOnly)) throw Error('暂无可重抽的楼层。');
    const input = retry ? s.floors.at(-1)!.input : editedText(p.input ?? '', 64, '行动');
    const { parts, matchedLore } = await this.composeTurn(s, input, retry, this.writerBudget(s, p));
    return { id: s.id, revision: s.revision, parts, matchedLore: matchedLore.length };
  }
  private async dispatch(p: Dispatch, mode: 'append' | 'regenerate') {
    const run = rpcRunner(this.run);
    const s=this.idle(p), h=target(p.harness);
    const retry = mode === 'regenerate';
    if (retry && (!s.floors.length || s.floors.at(-1)?.userOnly)) throw Error('暂无可重抽的楼层。');
    const input = retry ? s.floors.at(-1)!.input : p.input ?? '';
    if (p.dispatchMode !== undefined) dispatchMode(p.dispatchMode);
    const directed = p.dispatchMode === 'director' || (!p.thread && s.dispatchMode === 'director');
    // Neither needs a bound thread, so a story picks them in either dispatch mode.
    if (h === GEMINI_APP) return this.dispatchGemini(s, p, mode, input, run);
    if (h === EXTERNAL_API) return this.dispatchExternal(s, p, mode, input);
    if (directed) return this.dispatchDirector(s, p, h, mode, input, run);
    const binding = s.bindings[h];
    if (!binding || binding.thread!==localThreadId(p.thread)) throw Error('请先绑定专用会话。');
    const { prompt, matchedLore } = await this.composeTurn(s, input, retry, {}, p.promptParts);
    const current=await run(['thread','read',binding.thread]);
    check(current,h,binding.thread);
    if (this.get(p)!==s || current.status!=='completed' || current.turn?.turnId!==binding.cursor)
      throw Error('存档或线程已变更，请刷新或更换专用会话。');
    const pending:Pending={key:randomUUID(),harness:h,thread:binding.thread,input,mode,player:s.player,
      startedAt:Date.now(),matchedLoreCount:matchedLore.length};
    // Persist before dispatch. If the CLI times out, never replay an ambiguous send.
    this.save({...s,pending,preferredHarness:retry ? h : s.preferredHarness});
    const ack=await run(['thread','send',binding.thread,'--message-file','-','--watch','false'],prompt);
    check(ack,h,binding.thread);
    const reserved = this.get(p);
    if (reserved.pending!==pending || !ack.turnId || ack.turnId===binding.cursor || ack.status!=='running')
      throw Error('发送状态不明，请检查写作线程。');
    return this.save({...reserved,preferredHarness:h,pending:{...pending,turnId:ack.turnId}});
  }
  private prepareHandoff(tier: boolean) {
    // These paths are embedded literally in a single line and quoted by the director. A writer session's
    // command also names the working directory.
    const unsafe = /[\x00-\x1f\x7f-\x9f\u2028\u2029"$`\\]| (?:taskFile|outFile|handoff)=/;
    if (unsafe.test(this.handoffDir) || (!tier && unsafe.test(this.workspaceDir))) throw Error('调度目录含不安全字符。');
    ensureManagedRoles(this.codexhostDir);
    if (!tier) privateDir(this.workspaceDir);
    privateDir(this.handoffDir);
  }
  // v0.11: the director runs the AX helper once; it opens a new Gemini Task conversation in the
  // background and sends the whole turn as its message. Gemini hands the text back through the
  // bridge as <key>.out.md, so syncGemini finishes the turn as a native subagent's would.
  private async dispatchGemini(s: Story, p: Dispatch, mode: Draft['mode'], input: string, run: Runner) {
    const director = this.data.director;
    if (!director) throw Error('Gemini App 由酒馆导演唤醒，请先启动或绑定酒馆导演会话。');
    const helper = this.gemini.helper();
    this.prepareHandoff(true);
    this.gemini.sweep(this.activeKeys());
    if (/[\x00-\x1f\x7f-\x9f"$`\\]| (?:helper|handoff)=/.test(helper)) throw Error('Gemini 助手路径含不安全字符。');
    const writerRole = writerSlug(p.writerRole ?? s.writerRole ?? 'story-writer');
    const { prompt, matchedLore, summarySource } = await this.composeTurn(s, input, mode === 'regenerate',
      this.writerBudget(s, p), p.promptParts);
    const instructions = this.writerInstructions(writerRole, summarySource);
    const key = randomUUID(), nonce = newNonce();
    const message = geminiMessage({ key, nonce, title: geminiTitle(s.card.name, s.floors.length + (mode === 'regenerate' ? 0 : 1)),
      task: instructions ? instructions + '\n\n' + prompt : prompt });
    if (Buffer.byteLength(message) > REPLY_LIMIT) throw Error('角色指令与本轮任务合计超过 256 KiB，请精简。');
    const current = await this.directorPreflight(director, run);
    if (this.get(s) !== s || this.data.director !== director) throw Error('存档或导演会话已变更，请刷新。');
    const pending: Pending = { key, mode, input, player: s.player, harness: GEMINI_APP, thread: director.thread,
      dispatchKind: 'director', directorMode: 'subagent', directorThread: director.thread, directorHarness: director.harness,
      writerRole, handoffFile: key + '.md', outputFile: key + '.out.md', stage: 'dispatching', startedAt: Date.now(),
      matchedLoreCount: matchedLore.length };
    writeFileSync(join(this.handoffDir, key + '.md'), message, { mode: 0o600, flag: 'wx' });
    try {
      armRequest(this.handoffDir, key, nonce);
      this.save({ ...s, pending, preferredHarness: GEMINI_APP, writerRole });
    } catch (error) {
      this.removeHandoff(pending);
      throw error;
    }
    // The command is spelled out too, so a director started before v0.11 can follow it.
    const directive = `[TAVERN_GEMINI_DISPATCH] turnKey=${key} helper=${helper} handoff=${this.handoffDir}\n` +
      '请按 story-director 规则只执行一次下面的 Gemini 唤醒命令，不重试，不要读取交接目录里的文件，不要自行撰写正文；' +
      '命令返回后只原样回复它输出的最后一行回执和一行简短状态：\n' +
      `"${helper}" send --request "${key}" --handoff "${this.handoffDir}"`;
    const ack = await run(['thread', 'send', director.thread, '--message-file', '-', '--watch', 'false'], directive);
    check(ack, director.harness, director.thread);
    const reserved = this.get(p);
    if (reserved.pending !== pending || typeof ack.turnId !== 'string' || !ack.turnId ||
        ack.turnId === current.turn?.turnId || ack.status !== 'running')
      throw Error('发送状态不明，请检查导演会话。');
    return this.save({ ...reserved, pending: { ...pending, turnId: ack.turnId, directorTurnId: ack.turnId } });
  }
  // v0.11.1: the backend sends the turn to the shared external API itself, with the writer role as the
  // system message. The call lives only in memory, so a restart loses it: the turn is then discarded,
  // never sent twice.
  private async dispatchExternal(s: Story, p: Dispatch, mode: Draft['mode'], input: string) {
    const settings = normalizeExternalApi(this.data.externalApi, {});
    if (!settings.enabled) throw Error('外部 API 还没有启用，请先在「规划与分析 → 全局外部 API 设置」里打开。');
    if (!settings.url || !settings.model) throw Error('外部 API 还缺少接口地址或默认模型。');
    const apiKey = readApiKey(this.dir);
    const writerRole = writerSlug(p.writerRole ?? s.writerRole ?? 'story-writer');
    ensureManagedRoles(this.codexhostDir);
    const { prompt, matchedLore, summarySource } = await this.composeTurn(s, input, mode === 'regenerate',
      this.writerBudget(s, p), p.promptParts);
    const instructions = this.writerInstructions(writerRole, summarySource);
    if (Buffer.byteLength(instructions) + Buffer.byteLength(prompt) > REPLY_LIMIT)
      throw Error('角色指令与本轮任务合计超过 256 KiB，请精简。');
    if (this.get(s) !== s) throw Error('存档已变更，请刷新。');
    const key = randomUUID();
    // Only a model name the archive format accepts is kept with the floor; the call uses it either way.
    // The key stands in for a receipt: the call starts here, so nothing can be lost between send and ack.
    const pending: Pending = { key, mode, input, player: s.player, harness: EXTERNAL_API, thread: '', turnId: key, dispatchKind: 'external',
      stage: 'writing', writerRole, ...(MODEL_OPTION.test(settings.model) && { model: settings.model }),
      startedAt: Date.now(), matchedLoreCount: matchedLore.length };
    const saved = this.save({ ...s, pending, preferredHarness: EXTERNAL_API, writerRole });
    const messages: ExternalTask['messages'] = instructions
      ? [{ role: 'system', content: instructions }, { role: 'user', content: prompt }]
      : [{ role: 'user', content: prompt }];
    this.externalRuns.start(key, { messages, settings, apiKey }, this.proxy);
    return saved;
  }
  private syncExternal(current: Story, req: Pending) {
    const run = this.externalRuns.peek(req.key);
    if (!run) throw Error('外部 API 的这一轮已经中断（书房后端可能重启过），未写入。请放弃本轮后重试。');
    if (run.status === 'running') return current;
    if (run.status === 'failed') throw Error(`${run.error}未写入，可以放弃本轮后重试。`);
    const saved = this.completeTurn(current, req, '', req.key, run.text, true);
    this.externalRuns.take(req.key);
    return saved;
  }
  private async directorPreflight(director: NonNullable<Library['director']>, run: Runner) {
    const current = await run(['thread', 'read', director.thread]);
    check(current, director.harness, director.thread);
    if (current.pendingQuestions?.length) throw Error('酒馆导演会话正在等待你的确认，请先打开导演会话处理。');
    if (current.status === 'running') throw Error('酒馆导演正在收尾上一轮调度，请稍候几秒再试。');
    if (!lstatSync(this.handoffDir).isDirectory()) throw Error('交接目录无效。');
    return current;
  }
  private async dispatchDirector(s: Story, p: Dispatch, h: ThreadHarness, mode: Draft['mode'], input: string, run: Runner) {
    const director = this.data.director;
    if (!director) throw Error('请先启动或绑定酒馆导演会话。');
    const execMode = directorMode(p.directorMode ?? s.directorMode ?? 'thread');
    if (execMode === 'subagent' && h !== director.harness)
      throw Error('原生子代理模式不允许切换后端，请使用与导演相同的后端。');
    const tier = execMode === 'subagent' ? subagentTier(p.subagentTier ?? s.subagentTier ?? 'inherit') : undefined;
    if (tier && h !== 'antigravity' && tier !== 'inherit') throw Error('此后端的原生子代理仅支持 inherit 档位。');
    this.prepareHandoff(!!tier);
    const writerRole = writerSlug(p.writerRole ?? s.writerRole ?? 'story-writer');
    // A story's own choice wins; otherwise the model set for every story in 设定.
    const saved = s.writerModels[h], shared = this.data.writerDefaults[h];
    const fallback = saved?.model || saved?.thinking ? saved : shared;
    const config: WriterConfig = tier ? { model: 'subagent:' + tier } : writerConfig({
      model: p.model ?? fallback?.model ?? (h === 'antigravity' ? DEFAULT_DIRECTOR.model : undefined),
      // A saved thinking level belongs to its saved model: another model may not offer it.
      thinking: p.thinking ?? (p.model === undefined || p.model === fallback?.model ? fallback?.thinking : undefined),
    });
    const { prompt, matchedLore, summarySource } = await this.composeTurn(s, input, mode === 'regenerate',
      this.writerBudget(s, p), p.promptParts);
    // Thread delegation would apply the managed role as written, static summary rule included, so inline it.
    const inlineWriter = inlinesRole(writerRole, summarySource);
    const instructions = tier || inlineWriter ? this.writerInstructions(writerRole, summarySource) : '';
    const task = instructions ? instructions + '\n\n' + prompt : prompt;
    if (Buffer.byteLength(task) > REPLY_LIMIT) throw Error('角色指令与本轮任务合计超过 256 KiB，请精简。');
    const current = await this.directorPreflight(director, run);
    if (this.get(s) !== s || this.data.director !== director) throw Error('存档或导演会话已变更，请刷新。');
    const key = randomUUID(), handoffFile = key + '.md';
    const taskFile = join(this.handoffDir, handoffFile);
    const pending: Pending = { key, mode, input, player: s.player, harness: h, thread: director.thread, dispatchKind: 'director',
      directorMode: execMode, directorThread: director.thread, directorHarness: director.harness,
      writerRole, ...config, handoffFile, startedAt: Date.now(), matchedLoreCount: matchedLore.length };
    const next = { ...s, pending, preferredHarness: h, writerRole, directorMode: execMode };
    let directive: string;
    if (tier) {
      pending.stage = 'writing';
      pending.outputFile = key + '.out.md';
      const outFile = join(this.handoffDir, pending.outputFile);
      if (lstatSync(outFile, { throwIfNoEntry: false })) throw Error('原生子代理输出文件已存在，拒绝覆盖。');
      next.subagentTier = tier;
      directive = `[TAVERN_SUBAGENT_DISPATCH] turnKey=${key} tier=${tier} taskFile=${taskFile} outFile=${outFile}\n` +
        '请按 story-director 原生子代理模式派发并写完立刻销毁子代理，不要读取 taskFile 或 outFile，不要自行撰写正文。';
    } else {
      pending.stage = 'dispatching';
      pending.writerTaskName = '酒馆写手-' + key.slice(0, 8);
      next.writerModels = { ...s.writerModels, [h]: config };
      const role = inlineWriter ? 'none' : writerRole;
      const command = delegateCommand({ ...config, key, harness: h, role, taskName: pending.writerTaskName,
        cwd: this.workspaceDir, taskFile }, !this.data.skipWriterNotice);
      directive = `[TAVERN_DISPATCH] turnKey=${key} role=${role} harness=${h}` +
        ` model=${config.model ?? 'default'} thinking=${config.thinking ?? 'default'}` +
        ` taskName=${pending.writerTaskName} cwd=${this.workspaceDir} taskFile=${taskFile}\n` +
        '请按 story-director 规则直接派发该写手子会话，不要读取 taskFile，不要自行撰写正文。' + RUN_ONCE + '\n' + command;
    }
    writeFileSync(taskFile, task, { mode: 0o600, flag: 'wx' });
    try {
      this.save(next);
    } catch (error) {
      this.removeHandoff(pending);
      throw error;
    }
    const ack = await run(['thread', 'send', director.thread, '--message-file', '-', '--watch', 'false'], directive);
    check(ack, director.harness, director.thread);
    const reserved = this.get(p);
    if (reserved.pending !== pending || typeof ack.turnId !== 'string' || !ack.turnId ||
        ack.turnId === current.turn?.turnId || ack.status !== 'running')
      throw Error('发送状态不明，请检查导演会话。');
    return this.save({ ...reserved, pending: { ...pending, turnId: ack.turnId, directorTurnId: ack.turnId } });
  }
  private dispatchExternalBackground(s: Story, kind: BackgroundJobKind, label: string, task: ExternalTask, meta: BackgroundMeta) {
    const settings = normalizeExternalApi(this.data.externalApi, {});
    if (!settings.enabled) throw Error('请先启用外部 API。');
    if (!settings.url) throw Error('请填写外部 API 地址。');
    if (!task.modelOverride?.trim() && !settings.model) throw Error('请指定外部 API 模型。');
    const apiKey = readApiKey(this.dir);
    const key = randomUUID();
    const saved = this.saveRequest(s, { ...meta, key, kind, label, executor: 'external_api', stage: 'writing',
      directorMode: s.directorMode, harness: 'antigravity', directorThread: '', startedAt: Date.now() });
    this.externalRuns.start(key, { ...task, settings, apiKey }, this.proxy);
    return saved;
  }
  private async dispatchBackground(s: Story, kind: BackgroundJobKind, label: string,
    analysis: ExternalTask & { prompt: string }, meta: BackgroundMeta, run: Runner, delegate?: Delegate) {
    this.idle(s);
    if (!delegate && s.backgroundExecutor === 'external_api') return this.dispatchExternalBackground(s, kind, label, analysis, meta);
    const { prompt } = analysis;
    const director = this.data.director;
    if (!director) throw Error('请先启动或绑定酒馆导演会话。');
    // A delegated worker always gets its own session: a native subagent runs only on the director's harness.
    const native = !delegate && directorMode(s.directorMode) === 'subagent';
    this.prepareHandoff(native);
    const task = native ? readRoleInstructions('story-analyzer', this.codexhostDir) + '\n\n' + prompt : prompt;
    if (Buffer.byteLength(task) > REPLY_LIMIT) throw Error('分析任务超过 256 KiB，请精简。');
    const current = await this.directorPreflight(director, run);
    if (this.get(s) !== s || this.data.director !== director) throw Error('存档或导演会话已变更，请刷新。');
    const key = randomUUID(), handoffFile = key + '.md', taskFile = join(this.handoffDir, handoffFile);
    const { thread, harness } = director;
    const ag = harness === 'antigravity';
    const job: BackgroundJob = { ...meta, key, kind, label, directorMode: native ? 'subagent' : 'thread',
      harness: delegate?.harness ?? harness, ...(delegate && delegate.harness !== harness && { directorHarness: harness }),
      directorThread: thread, handoffFile, startedAt: Date.now(), stage: native ? 'writing' : 'dispatching' };
    let directive: string;
    if (native) {
      job.outputFile = key + '.out.md';
      const outFile = join(this.handoffDir, job.outputFile);
      if (lstatSync(outFile, { throwIfNoEntry: false })) throw Error('原生子代理输出文件已存在，拒绝覆盖。');
      const tier = ag ? this.data.backgroundTier ?? BACKGROUND_TIER_DEFAULT : 'inherit';
      directive = `[TAVERN_SUBAGENT_DISPATCH] turnKey=${key} tier=${tier} taskFile=${taskFile} outFile=${outFile}\n` +
        '请按 story-director 原生子代理模式派发分析子代理并写完立刻销毁，不要读取 taskFile 或 outFile，不要自行产出结果。';
    } else if (delegate) {
      const what = kind === 'image_gen' ? '配图' : '助手';
      job.writerTaskName = '酒馆' + what + '-' + key.slice(0, 8);
      const command = delegateCommand({ ...delegate, key, role: 'none', taskName: job.writerTaskName,
        cwd: this.workspaceDir, taskFile }, !this.data.skipWriterNotice);
      directive = `[TAVERN_DISPATCH] turnKey=${key} role=none harness=${delegate.harness}` +
        ` model=${delegate.model ?? 'default'} thinking=${delegate.thinking ?? 'default'}` +
        ` taskName=${job.writerTaskName} cwd=${this.workspaceDir} taskFile=${taskFile}\n` +
        `请按 story-director 规则直接派发该${what}子会话，不要读取 taskFile，不要自行产出结果。` + RUN_ONCE + '\n' + command;
    } else {
      job.writerTaskName = '酒馆分析-' + key.slice(0, 8);
      const bg = this.backgroundModel(harness, director);
      const command = delegateCommand({ ...bg, key, harness, role: 'story-analyzer', taskName: job.writerTaskName,
        cwd: this.workspaceDir, taskFile }, !this.data.skipWriterNotice);
      directive = `[TAVERN_DISPATCH] turnKey=${key} role=story-analyzer harness=${harness}` +
        ` model=${bg.model ?? 'default'} thinking=${bg.thinking ?? 'default'}` +
        ` taskName=${job.writerTaskName} cwd=${this.workspaceDir} taskFile=${taskFile}\n` +
        '请按 story-director 规则直接派发该分析子会话，不要读取 taskFile，不要自行产出结果。' + RUN_ONCE + '\n' + command;
    }
    writeFileSync(taskFile, task, { mode: 0o600, flag: 'wx' });
    try { this.saveRequest(s, job); }
    catch (error) { this.removeHandoff(job); throw error; }
    const ack = await run(['thread', 'send', thread, '--message-file', '-', '--watch', 'false'], directive);
    check(ack, harness, thread);
    const reserved = this.get(s);
    if (reserved.backgroundJob !== job || typeof ack.turnId !== 'string' || !THREAD_ID.test(ack.turnId) ||
        ack.turnId === current.turn?.turnId || ack.status !== 'running') throw Error('发送状态不明，请检查导演会话。');
    return this.saveRequest(reserved, { ...job, directorTurnId: ack.turnId });
  }

  async fillStart(p: Revision & { mode?: 'due' | 'full'; sheetUid?: string }) {
    const run = rpcRunner(this.run), s = this.idle(p);
    if (!s.tableDbConfig.enabled) throw Error('请先启用 TableDB。');
    if (p.mode !== undefined && p.mode !== 'due' && p.mode !== 'full') throw Error('填表模式无效。');
    const task = addons.buildTableFillTask(s, this.table(s), this.opening(s), p);
    if (!task) return s;
    const { targetOrdinal, sheetUids } = task;
    return this.dispatchBackground(s, 'table_fill', 'TableDB 填表', task, { targetOrdinal, sheetUids }, run);
  }
  async planStart(p: Revision & { input: string }) {
    const run = rpcRunner(this.run), s = this.idle(p);
    if (!s.plotPlannerConfig.enabled) throw Error('请先启用 QRF。');
    const input = editedText(p.input, 64, '行动');
    await this.ensureEjsForStory(s);
    let story = s, goalsPrefix: string | undefined;
    if (goalsActive(s)) {
      // Noted before anything can fail: these floors are not planned again on their own, so a broken,
      // stopped or abandoned plan never stands between the reader and the next floor.
      const current = this.idle(p);
      const { floor, prefix } = goalState(current);
      story = this.save({ ...current, plotGoalsAttempt: { floor, prefix } });
      goalsPrefix = prefix;
    }
    const memory = this.memory(story);
    const context = planningContext(story, input, this.data, memory);
    const task = addons.buildQrfTask(story, input, memory.tableDbState, memory.rubyLorebook, context);
    if (Buffer.byteLength(task.prompt) > REPLY_LIMIT)
      throw Error('QRF 规划材料与命中世界书合计超过 256 KiB，请精简设定或停用部分词条。');
    return this.dispatchBackground(story, 'qrf_plan', 'QRF 剧情规划', task,
      { inputHash: task.inputHash, loreIndexDigest: context.loreIndexDigest, ...(goalsPrefix && { goalsPrefix }) }, run);
  }
  saveGoals(p: Revision & { goals: unknown }) {
    const s = this.idle(p);
    if (!goalsActive(s)) throw Error('请先开启跨轮目标。');
    return this.save({ ...s, revision: s.revision + 1, plotGoals: editedGoals(s, p.goals) });
  }
  clearGoals(p: Revision) {
    return this.saveGoals({ ...p, goals: { long: '', mid: '', short: '', next: '' } });
  }
  clearPlan(p: Revision) {
    const s = this.idle(p);
    return this.save({ ...s, revision: s.revision + 1, pendingPlotPlan: undefined });
  }
  async runStart(p: Revision & { taskId?: number; force?: boolean }) {
    const run = rpcRunner(this.run), s = this.idle(p);
    if (!s.analyzerSettings.enabled || !addons.effectiveAnalyzerConfig(s).config) throw Error('请先配置并启用 RUBY。');
    if (p.taskId !== undefined) inRange(p.taskId, 0, Number.MAX_SAFE_INTEGER, '任务编号');
    if (p.force !== undefined) flag(p.force);
    const task = addons.buildRubyTask(s, this.archive(s), s.tableDbConfig.enabled ? this.table(s) : null,
      this.opening(s), resources(s, this.data).books, p);
    if (!task) return s;
    const { label, targetOrdinal, taskId, presetId } = task;
    return this.dispatchBackground(s, 'ruby_analyze', label, task, { targetOrdinal, taskId, presetId }, run);
  }

  imageSettings(p: unknown) {
    const v = p && typeof p === 'object' && !Array.isArray(p) ? p as Record<string, unknown> : {};
    if (v.harness !== undefined && !IMAGE_HARNESSES.includes(v.harness as typeof IMAGE_HARNESSES[number]))
      throw Error('配图后端只能是 Antigravity 或 Codex。');
    for (const key of ['model', 'thinking'] as const)
      if (v[key] !== undefined && v[key] !== '' && (typeof v[key] !== 'string' || !MODEL_OPTION.test(v[key] as string)))
        throw Error('配图模型或思考强度无效。');
    if (v.style !== undefined && (typeof v.style !== 'string' || [...v.style].length > 300)) throw Error('画风描述不能超过 300 字。');
    const current = this.data.imageGen;
    // A new harness starts from its own light default unless the request names a model.
    const switched = v.harness !== undefined && v.harness !== current.harness;
    const imageGen = normalizeImageSettings({ ...current, ...(switched && { model: undefined, thinking: undefined }),
      ...v, ...(v.model === '' && { model: undefined }), ...(v.thinking === '' && { thinking: undefined }) });
    this.updateLibrary({ imageGen });
    return this.imageSettingsView();
  }
  private imageSettingsView() {
    const { harness, model, thinking, style } = this.data.imageGen;
    const fallback: { model: string; thinking?: string } = IMAGE_DEFAULTS[harness];
    return { imageGen: { harness, style, model: model ?? fallback.model, thinking: thinking ?? fallback.thinking ?? '',
      defaults: IMAGE_DEFAULTS } };
  }
  async imageStart(p: Revision & { target?: unknown; floorIndex?: number; note?: unknown }) {
    const run = rpcRunner(this.run), s = this.idle(p);
    if (p.note !== undefined && (typeof p.note !== 'string' || [...p.note].length > 300)) throw Error('补充要求不能超过 300 字。');
    const settings = this.data.imageGen;
    const fallback: { model: string; thinking?: string } = IMAGE_DEFAULTS[settings.harness];
    const delegate: Delegate = { harness: settings.harness, model: settings.model ?? fallback.model,
      thinking: settings.thinking ?? fallback.thinking };
    const clip = (text: string, chars: number) => [...text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()]
      .slice(0, chars).join('');
    privateDir(this.workspaceDir);
    privateDir(this.inboxDir);
    const imageBase = 'img-' + randomUUID();
    const refs = (ids: (string | undefined)[]) => settings.harness !== 'antigravity' ? [] : ids
      .map((id, i) => placeReference(this.images, id, this.inboxDir, `${imageBase}-ref${i}`)).filter((x): x is string => !!x);
    let target: ImageTarget, label: string, brief: Omit<ImageBrief, 'harness' | 'outBase' | 'style' | 'note'>;
    const { card } = s;
    if (p.target === 'card') {
      target = { kind: 'card' };
      label = '生成角色头像';
      brief = { subject: `「${card.name}」的角色头像：胸像，面向观众，背景简洁`, aspect: '1:1', references: [],
        material: [`【角色】${card.name}`, `【设定】${clip(card.description, 1500)}`,
          card.personality && `【性格】${clip(card.personality, 300)}`].filter(Boolean).join('\n') };
    } else if (p.target === 'persona') {
      if (s.personaId === null) throw Error('这个故事没有选人设，请先在「玩家」里选一个人设再生成头像。');
      const persona = byId(this.data.personas, s.personaId, '人设');
      target = { kind: 'persona', personaId: persona.id };
      label = '生成玩家头像';
      brief = { subject: `玩家角色「${persona.name}」的头像：胸像，面向观众，背景简洁`, aspect: '1:1', references: [],
        material: [`【角色】${persona.name}`, `【设定】${clip(persona.description || '（没有写设定，请按名字和故事气质自由发挥）', 1500)}`,
          `【所在的故事】${card.name}：${clip(card.scenario || card.description, 300)}`].join('\n') };
    } else if (p.target === 'floor') {
      const i = inRange(p.floorIndex as number, 1, s.floors.length, '楼层') - 1;
      const floor = s.floors[i];
      if (floor.userOnly) throw Error('独立玩家消息没有配图。');
      target = { kind: 'floor', floorKey: floor.key, candidate: floor.activeCandidate ?? 0 };
      label = `第 ${i + 1} 楼配图`;
      const persona = s.personaId === null ? undefined : this.data.personas.find(x => x.id === s.personaId);
      brief = { subject: `故事第 ${i + 1} 楼的场景插画：选这一段最有画面感的时刻`, aspect: '16:9',
        references: refs([card.avatarImage, persona?.avatar]),
        material: [`【角色】${card.name}：${clip(card.description, 600)}`,
          floor.input && `【${floor.player ?? s.player}的行动】${clip(floor.input, 300)}`,
          `【本楼正文】${clip(floor.text, 2000)}`].filter(Boolean).join('\n') };
    } else throw Error('配图对象无效。');
    const prompt = imageTask({ ...brief, harness: settings.harness, outBase: join(this.inboxDir, imageBase),
      style: settings.style, note: typeof p.note === 'string' ? p.note.trim() : '' });
    try {
      return await this.dispatchBackground(s, 'image_gen', label, { prompt } as ExternalTask & { prompt: string },
        { imageTarget: target, imageBase }, run, delegate);
    } catch (error) {
      if (this.get(s).backgroundJob?.imageBase !== imageBase) clearInbox(this.inboxDir, imageBase);
      throw error;
    }
  }
  // An image travels in chunks: a large PNG is more than one Host message once it is base64.
  imageOpen(p: { imageId?: unknown }) {
    const { buffer, mime } = this.images.read(p?.imageId);
    return { ...this.downloads.begin(buffer, String(p.imageId)), mime };
  }
  imageClear(p: Revision & { target?: unknown; floorIndex?: number }) {
    const s = this.idle(p);
    if (p.target === 'card') return this.view(this.saveCardAvatar({ ...s, revision: s.revision + 1 }, undefined));
    if (p.target === 'persona') {
      if (s.personaId === null) throw Error('这个故事没有选人设。');
      this.savePersonaAvatar(s.personaId, undefined);
      return this.view(this.save({ ...this.get(s), revision: s.revision + 1 }));
    }
    if (p.target !== 'floor') throw Error('配图对象无效。');
    const i = inRange(p.floorIndex as number, 1, s.floors.length, '楼层') - 1;
    const floor = s.floors[i];
    if (floor.userOnly) throw Error('独立玩家消息没有配图。');
    const index = floor.activeCandidate ?? 0;
    const candidates = candidatesOf(floor).map((c, n) => {
      if (n !== index) return c;
      const { image: _, ...rest } = c;
      return rest;
    });
    return this.view(this.save({ ...s, revision: s.revision + 1, floors: s.floors.map((f, n) =>
      n === i ? activateCandidate(f, candidates, index) : f) }));
  }
  // An uploaded picture for the card (shared by its playthroughs) or for a persona.
  attachAvatar(p: { id?: string; revision?: number; personaId?: string; target?: unknown }, data: string) {
    const buffer = Buffer.from(data, 'base64');
    if (p.target === 'persona') {
      if (typeof p.personaId !== 'string') throw Error('请指定人设。');
      byId(this.data.personas, p.personaId, '人设');
      this.savePersonaAvatar(p.personaId, this.images.save(buffer));
      return this.personaList();
    }
    if (p.target !== 'card' || typeof p.id !== 'string' || typeof p.revision !== 'number') throw Error('请提供存档编号和版本。');
    const s = this.idle({ id: p.id, revision: p.revision });
    return this.view(this.saveCardAvatar({ ...s, revision: s.revision + 1 }, this.images.save(buffer)));
  }
  // The agent's reply is only a receipt; the picture is the file it was told to write.
  private finishImage(current: Story, job: BackgroundJob, raw: string) {
    const { imageTarget: target, imageBase } = job;
    if (!target || !imageBase || !/^img-[0-9a-f-]{36}$/.test(imageBase)) throw Error('配图任务记录不完整。');
    const buffer = takeInbox(this.inboxDir, imageBase);
    if (!buffer) {
      const why = /IMAGE_FAILED[ \t]+(.+)/.exec(raw)?.[1]?.trim();
      throw Error('配图助手没有交回图片' + (why ? '：' + [...why].slice(0, 200).join('') : '。请打开配图会话查看，或放弃本轮。'));
    }
    const id = this.images.save(buffer);
    const next = { ...current, backgroundJob: undefined, revision: current.revision + 1 };
    if (target.kind === 'card') return { story: this.saveCardAvatar(next, id), summary: '角色头像已更新。' };
    if (target.kind === 'persona') {
      if (this.data.personas.some(x => x.id === target.personaId)) {
        this.savePersonaAvatar(target.personaId, id);
        return { story: this.save(next), summary: '玩家头像已更新。' };
      }
      return { story: this.save(next), summary: '人设已被删除，这张头像没有保存。' };
    }
    const i = next.floors.findIndex(f => f.key === target.floorKey);
    const floor = next.floors[i];
    if (!floor || target.candidate >= candidatesOf(floor).length)
      return { story: this.save(next), summary: '那一楼已经不在了，这张配图没有保存。' };
    const candidates = candidatesOf(floor).map((c, n) => n === target.candidate ? { ...c, image: id } : c);
    next.floors = next.floors.map((f, n) => n === i ? activateCandidate(f, candidates, f.activeCandidate ?? 0) : f);
    return { story: this.save(next), summary: `第 ${i + 1} 楼的配图已生成。` };
  }
  async syncBackground(p: Ref) {
    const started = performance.now(), run = rpcRunner(this.run);
    const s = this.get(p), job = s.backgroundJob;
    if (!job || this.activeStops.has(job.key)) return { view: this.view(s) };
    if (job.stopping) throw Error('停止结果未确认，请重试停止或放弃本轮。');
    let completed: Record<string, unknown> | undefined;
    const failExternal = (reason: string): never => {
      addons.logExternalFailure(this.dir, s, job, reason);
      this.save({ ...s, backgroundJob: undefined });
      this.externalRuns.take(job.key);
      throw Error(reason);
    };
    const complete = (current: Story, req: BackgroundJob, raw: string) => {
      // A bad model response is terminal. Disk errors must leave the result available for retry.
      function apply<T>(fn: () => T): T {
        if (req.executor !== 'external_api') return fn();
        try { return fn(); }
        catch { return failExternal('外部模型返回的分析结果格式无效，请检查提示词后重试。'); }
      }
      const executor = req.executor === 'external_api' ? req.executor : req.directorMode;
      if (Buffer.byteLength(raw) > REPLY_LIMIT) throw Error('结果超过 256 KiB，未写入。');
      if (req.kind === 'image_gen') {
        const { story, summary } = this.finishImage(current, req, raw);
        completed = { kind: req.kind, label: req.label, summary };
        this.removeHandoff(req);
        this.collectImages();
        return story;
      }
      if (req.kind === 'helper_gen') {
        const text = raw.trim();
        if (!text) throw Error('模型没有返回内容。');
        this.helperResults.set(req.key, { id: current.id, request: req.helperRequest ?? '', text, claimHash: req.helperClaimHash });
        while (this.helperResults.size > 16) this.helperResults.delete(this.helperResults.keys().next().value!);
        completed = { kind: req.kind, label: req.label, key: req.key, request: req.helperRequest ?? '', summary: '脚本的生成请求已完成。' };
        const saved = this.save({ ...current, backgroundJob: undefined });
        if (req.executor === 'external_api') this.externalRuns.take(req.key);
        else this.removeHandoff(req);
        return saved;
      }
      const next = { ...current, backgroundJob: undefined, revision: current.revision + 1 };
      const { kind, label, targetOrdinal, sheetUids, inputHash, taskId, presetId } = req;
      const planned = req.goalsPrefix ? goalState(current) : undefined;
      if (kind === 'qrf_plan' && inputHash && planned && planned.prefix !== req.goalsPrefix) {
        completed = { kind, label, ok: false, error: '规划期间前文有变化，这次的细纲和目标没有写入。' };
      } else if (kind === 'qrf_plan' && inputHash) {
        const director = planned
          ? apply(() => parseDirectorOutput(raw, current.plotPlannerConfig.enableChronicleRecall)) : undefined;
        next.pendingPlotPlan = apply(() => addons.finishQrfOutput(current, raw, inputHash, req.loreIndexDigest, director));
        // One save writes the ledger and the plan together.
        if (planned && director?.goals) next.plotGoals = plannedGoals(current, planned, director.goals, director.nextRefresh);
        completed = { kind, label, recalledCodes: next.pendingPlotPlan.recalledCodes, summary: '剧情细纲已就绪。' };
      } else if (kind === 'table_fill' && targetOrdinal && sheetUids?.length) {
        const db = this.table(current);
        if (db.lastJob?.key !== req.key) {
          const result = apply(() => addons.applyTableFillOutput(db, raw, targetOrdinal, sheetUids, executor,
            current.tableDbConfig.specialIndexLockEnabled));
          db.lastJob = { key: req.key, result };
          addons.writeTableDbState(this.dir, db);
        }
        completed = { kind, label, ...db.lastJob.result };
      } else if (kind === 'ruby_analyze' && taskId !== undefined && presetId && targetOrdinal !== undefined) {
        const archive = this.archive(current);
        if (archive.lastJob?.key !== req.key) {
          const task = addons.rubyTask(current, taskId, presetId);
          const result = apply(() => addons.applyRubyOutput(current, archive, task, raw, targetOrdinal, executor));
          archive.lastJob = { key: req.key, result };
          addons.writeAnalyzerState(this.dir, archive);
        }
        completed = { kind, label, ...archive.lastJob.result };
      } else throw Error('后台任务记录不完整。');
      const saved = this.save(next);
      if (req.executor === 'external_api') this.externalRuns.take(req.key);
      else this.removeHandoff(req);
      return saved;
    };
    if (job.executor === 'external_api') {
      const result = this.externalRuns.peek(job.key);
      if (!result) throw Error('外部分析任务已中断或结果已过期，请放弃本轮后重试。');
      if (result.status === 'running') return { view: this.view(s) };
      if (result.status === 'failed') return failExternal(result.error);
      const saved = complete(s, job, result.text);
      return { view: this.view(saved), completed };
    }
    const story = await this.syncDirector(p, job, run, started, complete);
    return { view: this.view(story), ...(completed && { completed }) };
  }
  async stopBackground(p: Ref & { key: string }) {
    const s = this.get(p), job = s.backgroundJob;
    if (!job || job.key !== p.key) throw Error('后台任务已更新。');
    if (job.executor === 'external_api') return this.forgetBackground(p);
    if (this.activeStops.has(job.key)) throw Error('正在停止后台任务。');
    const stopping = this.saveRequest(s, { ...job, stopping: true });
    this.activeStops.add(job.key);
    try { return await this.stopDirector(stopping, rpcRunner(this.run)); }
    finally { this.activeStops.delete(job.key); }
  }
  async discardBackground(p: Ref & { key: string }) {
    const job = this.get(p).backgroundJob;
    if (!job || job.key !== p.key) throw Error('后台任务已更新。');
    if (job.executor === 'external_api') return this.forgetBackground(p);
    // Try to stop a verified live turn. Explicit discard must also work after a lost receipt or failed stop.
    if (!job.stopping) {
      try { return await this.stopBackground(p); }
      catch {
        if (this.get(p).backgroundJob?.key !== p.key) return this.get(p);
      }
    }
    return this.forgetBackground(p);
  }
  private forgetBackground(p: Ref & { key: string }) {
    const s = this.get(p), job = s.backgroundJob;
    if (!job || job.key !== p.key) throw Error('后台任务已更新。');
    if (job.executor === 'external_api') this.externalRuns.abort(job.key);
    const saved = this.save({ ...s, backgroundJob: undefined });
    if (job.executor !== 'external_api') this.removeHandoff(job);
    return saved;
  }

  getTableDb(p: Ref) {
    return addons.tableDbWirePayload(this.table(this.get(p)));
  }
  private saveTable(next: Story, db: ReturnType<typeof addons.readTableDbState>) {
    const previous = this.table(this.get(next));
    addons.writeTableDbState(this.dir, db);
    try { this.save(next); }
    catch (error) {
      addons.writeTableDbState(this.dir, previous);
      throw error;
    }
    return { view: this.view(next), tabledb: addons.tableDbWirePayload(db) };
  }
  editTable(p: Revision & addons.RowEdit, op: Parameters<typeof addons.editTable>[1]) {
    const s = this.idle(p), db = this.table(s);
    const rowId = addons.editTable(db, op, p, s.tableDbConfig.specialIndexLockEnabled);
    addons.captureManualEdit(db, addons.currentStoryOrdinal(s, this.opening(s)), !!s.floors.length);
    return { rowId, ...this.saveTable({ ...s, revision: s.revision + 1 }, db) };
  }
  exportTemplate(p: Ref & { includeDataRows?: boolean }) {
    const db = this.table(this.get(p));
    const json = addons.exportTemplate(db, p.includeDataRows === undefined ? false : flag(p.includeDataRows));
    return { json, filename: 'TableDB.json', bytes: Buffer.byteLength(json) };
  }
  replaceTable(p: Revision & { json?: string; name?: string; useDefault?: boolean; confirmOverwrite?: boolean }, reset: boolean) {
    const s = this.idle(p), current = this.table(s);
    const keep = reset && p.useDefault !== undefined && !flag(p.useDefault);
    const json = reset ? (keep ? s.tableDbConfig.customTemplateJson ?? '' : '') : editedText(p.json ?? '', 768, '模板');
    const name = reset ? (keep ? s.tableDbConfig.customTemplateName : '') : p.name?.trim() ?? '';
    const db = addons.newTableDb(s, json, name);
    if (Buffer.byteLength(db.templateName) > 512) throw Error('模板名过长。');
    const info = { templateName: db.templateName, sheetCount: db.sheetOrder.length };
    if (addons.hasTableDbDataToProtect(current) && p.confirmOverwrite !== true)
      return { needsConfirm: true as const, stats: addons.tableDbStats(current), ...info };
    const tableDbConfig = { ...s.tableDbConfig, customTemplateJson: json ? addons.exportTemplate(db) : '',
      customTemplateName: json ? db.templateName : '' };
    const next = { ...s, revision: s.revision + 1, tableDbConfig, pendingPlotPlan: undefined };
    return { needsConfirm: false as const, ...info, ...this.saveTable(next, db) };
  }
  rollbackTable(p: Revision & { ordinal: number }) {
    const s = this.idle(p), db = this.table(s);
    const result = addons.rollbackTable(db, inRange(p.ordinal, 0, addons.currentStoryOrdinal(s, this.opening(s)), '楼层'));
    addons.dropReplySnapshots(db, p.ordinal);
    return { ...result, ...this.saveTable({ ...s, revision: s.revision + 1 }, db) };
  }

  getAnalyzer(p: Ref) {
    const s = this.get(p);
    return addons.analyzerWirePayload(s, this.archive(s));
  }
  analyzerConfig(p: Revision & { json?: string }, clear: boolean) {
    const s = this.idle(p);
    const next = { ...s, revision: s.revision + 1, analyzerSettings: { ...s.analyzerSettings, activePresetId: '' } };
    if (clear) delete next.customAnalyzerConfig;
    else {
      const raw = JSON.parse(editedText(p.json ?? '', 512, 'RUBY 配置'));
      const config = normalizeAnalyzerConfigData(raw?.RubyAnalyzer ?? raw?.rubyAnalyzer ?? raw?.periodicAnalyzer ?? raw);
      if (!config || jsonBytes(config) > 512 * 1024) throw Error('RUBY 配置无效或过大。');
      next.customAnalyzerConfig = config;
    }
    return this.save(next);
  }
  private saveAnalyzer(s: Story, state: addons.AnalyzerState) {
    const previous = this.archive(s);
    addons.writeAnalyzerState(this.dir, state);
    const next = { ...s, revision: s.revision + 1 };
    try { this.save(next); }
    catch (error) {
      addons.writeAnalyzerState(this.dir, previous);
      throw error;
    }
    return { view: this.view(next), analyzer: addons.analyzerWirePayload(next, state) };
  }
  editAnalyzer(p: Revision & { uid: string | number; enabled?: boolean }, remove: boolean) {
    const s = this.idle(p), state = this.archive(s);
    const entries = state.chatLorebook.entries, index = entries.findIndex(e => e.uid === String(p.uid));
    if (index < 0) throw Error('档案条目不存在。');
    if (remove) entries.splice(index, 1);
    else entries[index].enabled = p.enabled === undefined ? !entries[index].enabled : flag(p.enabled);
    return this.saveAnalyzer(s, state);
  }
  rollbackAnalyzer(p: Revision & { ordinal?: number; snapshotId?: string }) {
    const s = this.idle(p), state = this.archive(s);
    if (p.ordinal !== undefined) inRange(p.ordinal, 0, addons.currentStoryOrdinal(s, this.opening(s)), '楼层');
    const index = p.snapshotId === undefined ? undefined : state.snapshots.findIndex(snap => snap.id === p.snapshotId);
    addons.rollbackAnalyzer(s, state, p.ordinal, index);
    return this.saveAnalyzer(s, state);
  }

  private removeHandoff(req: Directed) {
    if (typeof req.key !== 'string' || !THREAD_ID.test(req.key) ||
        !lstatSync(this.handoffDir, { throwIfNoEntry: false })?.isDirectory()) return;
    // The Gemini request record goes first: without it the bridge refuses a late submission.
    if (GEMINI_REQUEST.test(req.key)) rmSync(join(this.handoffDir, req.key + GEMINI_FILES[0]), { force: true });
    if (req.handoffFile === req.key + '.md') rmSync(join(this.handoffDir, req.handoffFile), { force: true });
    if (req.outputFile === req.key + '.out.md') rmSync(join(this.handoffDir, req.outputFile), { force: true });
    if ('kind' in req && req.imageBase && /^img-[0-9a-f-]{36}$/.test(req.imageBase)) clearInbox(this.inboxDir, req.imageBase);
    if (GEMINI_REQUEST.test(req.key)) {
      for (const suffix of GEMINI_FILES) rmSync(join(this.handoffDir, req.key + suffix), { force: true });
      this.gemini.forget(req.key);
    }
  }
  private readSubagentOutput(req: Directed) {
    if (typeof req.key !== 'string' || !THREAD_ID.test(req.key) || req.outputFile !== req.key + '.out.md' ||
        !lstatSync(this.handoffDir, { throwIfNoEntry: false })?.isDirectory())
      throw Error('原生子代理输出文件路径无效。');
    const path = join(this.handoffDir, req.outputFile);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) throw Error(NO_SUBAGENT_OUTPUT);
    if (!info.isFile() || info.nlink !== 1) throw Error('原生子代理输出必须是普通文件，不允许符号链接或硬链接。');
    if (info.size > REPLY_LIMIT) throw Error('结果超过 256 KiB，未写入。');
    // Recheck the opened inode and bound reads even if the output changes after lstat.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size)
        throw Error('原生子代理输出文件已变更，请重试。');
      const buffer = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, length);
        if (!count) break;
        length += count;
      }
      const after = fstatSync(fd);
      if (length !== info.size || after.nlink !== 1 || after.size !== info.size || after.ctimeMs !== info.ctimeMs) throw Error('原生子代理输出文件已变更，请重试。');
      const text = buffer.toString('utf8', 0, length);
      if (!text.trim()) throw Error(NO_SUBAGENT_OUTPUT);
      return text;
    } finally {
      closeSync(fd);
    }
  }
  private async readPending(req: Pending, run: Runner) {
    const reply=await run(['thread','read',req.thread]);
    check(reply,req.harness,req.thread);
    if (reply.turn?.turnId!==req.turnId) throw Error('线程已切换回合，拒绝写入或取消。');
    return reply;
  }
  async sync(p: Ref, { recoverProtectedPaths = false } = {}) {
    const started = performance.now();
    const run = rpcRunner(this.run);
    const s = this.get(p), req = s.pending;
    if (!req) return s;
    if (req.stopping) {
      if (this.activeStops.has(req.key)) return s;
      throw Error('停止结果未确认，请重试停止或放弃本轮。');
    }
    if (req.dispatchKind === 'external') return this.syncExternal(s, req);
    // A lost director ack is recoverable by task name / turn key without replaying the send.
    if (req.dispatchKind === 'director') return this.syncDirector(p, req, run, started);
    if (!req.turnId) throw Error('未收到发送回执，请先检查原线程，必要时放弃本轮。');
    const reply = await this.readPending(req, run);
    // Reference cleanup keeps the pending object. Stop, discard and commit replace it.
    const current = this.get(p);
    if (current.pending !== req) return current;
    if (reply.pendingQuestions?.length) {
      if (req.blockedReason === 'approval') return current;
      return this.save({ ...current, pending: { ...req, blockedReason: 'approval' } });
    }
    if (req.blockedReason && (reply.status === 'running' || reply.status === 'completed')) {
      const { blockedReason, ...pending } = req;
      this.save({ ...current, pending });
    }
    if (reply.status === 'running') return this.get(p);
    if (reply.status!=='completed' || reply.turn?.status!=='completed' ||
        reply.result?.availability!=='available' || !reply.result.text?.trim()) throw Error('未取得成功的最终正文，未写入。');
    return this.completeTurn(current, req, req.thread, req.turnId, reply.result.text, recoverProtectedPaths);
  }
  private async readDirector(req: Directed, run: Runner) {
    const thread = directorId(req);
    const reply = await run(['thread', 'read', thread]);
    check(reply, 'kind' in req ? req.directorHarness ?? req.harness : req.directorHarness ?? threadTarget(reply.harnessId ?? ''), thread);
    if (req.directorMode === 'subagent' && req.directorTurnId && reply.turn?.turnId &&
        req.directorTurnId !== reply.turn.turnId) throw Error('导演会话已切换回合，拒绝写入或取消。');
    return reply;
  }
  private async readWriter(req: Directed, run: Runner) {
    const thread = req.writerThread;
    if (!thread || thread === req.directorThread || ('thread' in req && thread === req.thread) || !THREAD_ID.test(thread))
      throw Error('写手线程无效。');
    const reply = await run(['thread', 'read', thread]);
    check(reply, req.harness, thread);
    if (req.writerTurnId && reply.turn?.turnId && req.writerTurnId !== reply.turn.turnId)
      throw Error('写手线程已切换回合，拒绝写入或取消。');
    if ('kind' in req && reply.status === 'completed' && !reply.turn?.turnId)
      throw Error('分析线程缺少完成回合，拒绝写入。');
    return reply;
  }
  private saveRequest(s: Story, req: Directed) {
    return this.save('kind' in req ? { ...s, backgroundJob: req } : { ...s, pending: req });
  }
  private pollStatus(s: Story, req: Directed, reply: Reply) {
    const approval = !!reply.pendingQuestions?.length;
    if (('kind' in req ? s.backgroundJob : s.pending) === req && approval === !!req.blockedReason) return s;
    const { blockedReason, ...pending } = req;
    return this.saveRequest(s, approval ? { ...pending, blockedReason: 'approval' } : pending);
  }
  // A Gemini turn is decided by files, not by the director's reply: the helper's <key>.ax.json says
  // whether the message went out, the bridge's <key>.out.md or <key>.err.json how Gemini finished.
  // The director only matters until the helper has run.
  private async syncGemini(p: Ref, req: Pending, run: Runner, rechecked = false): Promise<Story> {
    const current = this.get(p);
    if (current.pending !== req) return current;
    const outcome = geminiOutcome(this.handoffDir, req.key);
    const sent = !!outcome.ax?.ok && SENT_STAGES.has(outcome.ax.stage);
    if (outcome.output) {
      this.countGemini(req.key, 'sent');
      this.countGemini(req.key, 'submitted');
      return this.completeTurn(current, req, directorId(req), req.directorTurnId ?? req.key, this.readSubagentOutput(req), true);
    }
    if (outcome.error) {
      this.countGemini(req.key, 'sent');
      this.countGemini(req.key, 'failed');
      throw Error(`Gemini 没能完成本轮：${outcome.error}。未写入，可以打开 Gemini 查看，或放弃本轮。`);
    }
    if (outcome.ax) {
      if (!sent) throw Error(axFailure(outcome.ax.stage));
      this.countGemini(req.key, 'sent');
      if (geminiEnded(outcome)) {
        this.countGemini(req.key, 'failed');
        throw Error('Gemini 的任务已经结束，但没有交稿，可能被 Gemini 的安全策略拦下了。未写入，' +
          '可以打开 Gemini 查看这一轮的对话，或放弃本轮后重试。');
      }
      const age = Date.now() - (req.startedAt ?? Date.now());
      if (age > GEMINI_WAIT_MS) throw Error('Gemini 已经 20 分钟没有交稿。请打开 Gemini 查看这一轮的任务，或放弃本轮。');
      // A look at the Task now and then, so an ending without a text shows up in a minute, not twenty.
      if (age > GEMINI_CHECK_AFTER_MS) this.gemini.check(req.key);
      if (req.stage === 'writing' && !req.blockedReason) return current;
      const { blockedReason, ...rest } = req;
      return this.saveRequest(current, { ...rest, stage: 'writing' });
    }
    const director = await this.readDirector(req, run);
    const latest = this.get(p);
    if (latest.pending !== req) return latest;
    const story = this.pollStatus(latest, req, director);
    if (director.pendingQuestions?.length || director.status === 'running') return story;
    // The helper writes its result before the director can finish, so look once more before giving up.
    const late = geminiOutcome(this.handoffDir, req.key);
    if (!rechecked && story.pending && (late.ax || late.output || late.error)) return this.syncGemini(p, story.pending, run, true);
    throw Error('酒馆导演没有运行 Gemini 唤醒命令，未写入。请打开导演会话查看，或放弃本轮。');
  }
  private countGemini(key: string, event: GeminiUsageEvent) {
    const mark = key + ':' + event;
    if (this.geminiCounted.has(mark)) return;
    this.geminiCounted.add(mark);
    this.gemini.recordUsage(event);
  }
  /**
   * Stop on our side also stops the Task in Gemini, in the background and only if the helper may have
   * sent it. Whatever happens there, the bridge refuses the text once the request record is gone.
   */
  private stopGeminiTask(req: Pending) {
    if (!GEMINI_REQUEST.test(req.key)) return;
    const outcome = geminiOutcome(this.handoffDir, req.key);
    const attempted = !!outcome.ax?.ok || lstatSync(join(this.handoffDir, req.key + '.lock'), { throwIfNoEntry: false });
    if (attempted && !outcome.output && !outcome.error) this.gemini.stop(req.key, outcome.ax?.conversation);
  }
  private async syncDirector(p: Ref, req: Directed, run: Runner, started: number,
    completeBackground?: (s: Story, job: BackgroundJob, raw: string) => Story) {
    if (!('kind' in req) && req.harness === GEMINI_APP) return this.syncGemini(p, req, run);
    const field = 'kind' in req ? 'backgroundJob' : 'pending';
    if (req.directorMode === 'subagent') {
      const director = await this.readDirector(req, run);
      const current = this.get(p);
      if (current[field] !== req) return current;
      const story = this.pollStatus(current, req, director);
      if (director.pendingQuestions?.length || director.status === 'running') return story;
      // The director turn itself may have completed while reporting a failed native writer.
      const receipt = /^\[TAVERN_SUBAGENT_DONE\][ \t]+turnKey=(\S+)[ \t]+status=(completed|failed)\b/m
        .exec(director.result?.text ?? '');
      if (director.status !== 'completed' || director.turn?.status !== 'completed' || !director.turn.turnId ||
          ('kind' in req && !receipt) || (receipt && (receipt[1] !== req.key || receipt[2] === 'failed')))
        throw Error('原生子代理执行未完成，未写入。请打开导演会话查看或放弃本轮。');
      const rawText = this.readSubagentOutput(req);
      return 'kind' in req ? completeBackground!(story, req, rawText) : this.completeTurn(story, req, directorId(req), director.turn.turnId, rawText, true);
    }
    if (req.stage === 'dispatching') {
      const [director, list] = await Promise.all([this.readDirector(req, run), listChildren(req, run)]);
      const current = this.get(p);
      if (current[field] !== req) return current;
      // Watch notifications can advance the director turn before the first poll.
      const writer = dispatchedWriter(req, list, director);
      if (!writer) {
        if (director.pendingQuestions?.length || director.status === 'running') return this.pollStatus(current, req, director);
        throw Error('酒馆导演未能派发写手子会话，请打开导演会话查看或放弃本轮。');
      }
      const { blockedReason, ...pending } = req;
      req = { ...pending, stage: 'writing', writerThread: writer.writerThread,
        ...(writer.writerTurnId && { writerTurnId: writer.writerTurnId }) };
      const writing = this.saveRequest(current, req);
      if (performance.now() - started > RPC_BUDGET_MS - 1000) return writing;
    }
    const reply = await this.readWriter(req, run);
    const current = this.get(p);
    if (current[field] !== req) return current;
    if (!req.writerTurnId && reply.turn?.turnId) req = { ...req, writerTurnId: reply.turn.turnId };
    const story = this.pollStatus(current, req, reply);
    if (reply.pendingQuestions?.length || reply.status === 'running') return story;
    if (reply.status !== 'completed' || reply.turn?.status !== 'completed' || !req.writerTurnId ||
        reply.result?.availability !== 'available' || !reply.result.text?.trim())
      throw Error('写手子会话未返回有效正文，未写入。请打开写手会话查看或放弃本轮。');
    if ('kind' in req) return completeBackground!(story, req, reply.result.text);
    let lookup = this.modelLookups.get(req.key);
    if (!lookup) {
      this.modelLookups.set(req.key, lookup = this.lookupModel(req, run, started));
      while (this.modelLookups.size > 16) this.modelLookups.delete(this.modelLookups.keys().next().value!);
    }
    const actual = await lookup;
    // Stopped, discarded or committed by another poll while the sessions were being listed.
    const latest = this.get(p);
    if (latest.pending !== story.pending) return latest;
    const saved = this.completeTurn(latest, { ...req, ...actual }, req.writerThread!, req.writerTurnId,
      reply.result.text, true);
    this.modelLookups.delete(req.key);
    return saved;
  }
  /**
   * What the writer's session says it ran on. Only a record for the floor: it never throws, is given less
   * than the poll has left and answers nothing rather than hold the reply back.
   */
  private async lookupModel(req: Pending, run: Runner, started: number): Promise<Partial<Pending> | undefined> {
    const room = RPC_BUDGET_MS - COMMIT_RESERVE_MS - (performance.now() - started);
    if (room < 500) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([
        run(['thread', 'list', '--cwd', this.workspaceDir, '--limit', '100']),
        new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), room); }),
      ]);
      const row: Record<string, unknown> | undefined = reply?.threads
        ?.find(t => t?.threadId === req.writerThread && t?.harnessId === req.harness);
      const model = reportedOption(row?.model, req.harness);
      if (!model) return;
      const thinking = reportedOption(row!.thinking, req.harness);
      // A level the session did not report stays a request, never the level it ran on.
      return { model, thinking, modelVerified: true,
        requestedModel: req.model === model ? undefined : req.model,
        requestedThinking: req.thinking === thinking ? undefined : req.thinking };
    } catch { return; }
    finally { clearTimeout(timer); }
  }
  private completeTurn(current: Story, req: Pending, thread: string, turnId: string, rawText: string,
    recoverProtectedPaths: boolean) {
    if (Buffer.byteLength(rawText) > REPLY_LIMIT) throw Error('结果超过 256 KiB，未写入。');
    const directed = req.dispatchKind === 'director';
    const { key, harness, input, matchedLoreCount, mode = 'append', startedAt, player = current.player } = req;
    // Only a bound thread moves its cursor; a director's writer or the external API leaves the bindings alone.
    const bound = !directed && req.dispatchKind !== 'external' && isThreadHarness(harness);
    const turn: Turn = { key, harness, thread, turnId, input, player, ...writerMetadata(req),
      ...(matchedLoreCount === undefined ? {} : { matchedLoreCount }),
      ...(startedAt === undefined ? {} : { durationMs: Math.max(0, Date.now() - startedAt) }) };
    const next = { ...current, pending: undefined, revision: current.revision + 1,
      bindings: bound ? { ...current.bindings, [harness]: { thread, cursor: turnId } } : current.bindings };
    let saved: Story;
    try {
      const floors = completedFloors(current, mode, { ...turn, startedAt }, rawText);
      saved = this.saveFloors({ ...next, floors }, mode === 'regenerate' ? floors.length - 1 : undefined, mode === 'regenerate');
    } catch (error) {
      if (!(error instanceof FloorError) || !/<\/?update(?:variable)?\b/i.test(rawText)) throw error;
      // Direct Studio callers can still retry a rejected read-only write on the same turn.
      if (error.protectedPath && !recoverProtectedPaths) throw error;
      const draft: Draft = { ...turn, mode, rawText, proseText: stripUpdates(rawText), reason: error.message,
        ...(directed && { dispatchKind: 'director' }), ...(req.dispatchKind === 'external' && { dispatchKind: 'external' }) };
      saved = this.save({ ...next, draft });
    }
    // The native output is the only copy until a floor or recoverable draft is durable.
    if (directed) this.removeHandoff(req);
    return saved;
  }
  private currentDraft(p: Revision) {
    const story = this.get(p);
    if (story.pending || !story.draft || story.revision !== p.revision) throw Error('草稿不存在或存档已更新，请刷新。');
    return { story, draft: story.draft };
  }
  commitDraft(p: Revision & { text: string; ignoreUpdate?: boolean }) {
    const { story, draft } = this.currentDraft(p);
    if (typeof p.text !== 'string' || !p.text.trim() || Buffer.byteLength(p.text) > REPLY_LIMIT)
      throw Error('草稿不能为空或超过 256 KiB。');
    const { mode, rawText, proseText, reason, dispatchKind, ...turn } = draft;
    const floors = completedFloors(story, mode, turn, p.text, p.ignoreUpdate === true);
    const next = { ...story, floors, draft: undefined, pendingPlotPlan: undefined, revision: story.revision + 1 };
    checkedResponse(this.view(next));
    return this.saveFloors(next, mode === 'regenerate' ? floors.length - 1 : undefined, mode === 'regenerate');
  }
  discardDraft(p: Revision) {
    const { story, draft } = this.currentDraft(p);
    const bindings = { ...story.bindings };
    if (draft.dispatchKind !== 'director' && !draft.writerThread && isThreadHarness(draft.harness)) delete bindings[draft.harness];
    return this.save({ ...story, bindings, draft: undefined, revision: story.revision + 1 });
  }
  private async stopDirector(stopping: Story, run: Runner) {
    const req = stopping.backgroundJob ?? stopping.pending!;
    const active = () => this.get(stopping)['kind' in req ? 'backgroundJob' : 'pending'] === req;
    const cancel = async (reply: Reply, turnId?: string) => {
      if (!active() || reply.status !== 'running') return;
      if (!turnId || reply.turn?.status !== 'running' || reply.turn.turnId !== turnId)
        throw Error('未确认活动回合，请查看原线程。');
      const ack = await run(['thread', 'cancel', reply.threadId!]);
      check(ack, threadTarget(reply.harnessId!), reply.threadId!);
      if (!ack.cancelled || ack.turnId !== turnId) throw Error('未确认停止，请查看原线程。');
    };
    const stopChild = async (child: ReturnType<typeof listedWriters>[number]) => {
      const writer = await this.readWriter({ ...req, writerThread: child.threadId, writerTurnId: child.turnId }, run);
      await cancel(writer, child.turnId ?? writer.turn?.turnId);
    };
    // Extra same-named children. Nothing they write can be committed, so none of them may hold up the stop,
    // and they run side by side so that one failing or hanging leaves the others their time.
    const stopExtras = (children: ReturnType<typeof listedWriters>) => Promise.allSettled(children.map(stopChild));
    const stopCurrentDirector = async () => {
      if (!active()) return;
      const director = await this.readDirector(req, run);
      if (req.directorTurnId && director.turn?.turnId === req.directorTurnId) await cancel(director, req.directorTurnId);
    };
    if (!('kind' in req) && req.harness === GEMINI_APP) {
      this.stopGeminiTask(req);
      await stopCurrentDirector();
    } else if (req.directorMode === 'subagent') {
      await stopCurrentDirector();
    } else if ('kind' in req && req.stage === 'dispatching') {
      const [director, list] = await Promise.all([this.readDirector(req, run), listChildren(req, run)]);
      const child = dispatchedWriter(req, list, director);
      if (child && active()) {
        const writer = await this.readWriter({ ...req, ...child }, run);
        await cancel(writer, child.writerTurnId ?? writer.turn?.turnId);
      }
      if (req.directorTurnId && director.turn?.turnId === req.directorTurnId) await stopCurrentDirector();
      // Last, so the cleanup cannot use up the time the director's own stop needs.
      if (active()) await stopExtras(listedWriters(req, list).filter(t => t.threadId !== child?.writerThread));
    } else if (req.stage === 'writing') {
      const writer = await this.readWriter(req, run);
      await cancel(writer, req.writerTurnId ?? writer.turn?.turnId);
      if (active()) {
        const extras = await listChildren(req, run)
          .then(list => listedWriters(req, list).filter(t => t.threadId !== req.writerThread)).catch(() => []);
        if (active()) await stopExtras(extras);
      }
    } else {
      const [first, ...extras] = listedWriters(req, await listChildren(req, run));
      if (first && active()) await stopChild(first);
      await stopCurrentDirector();
      if (active()) await stopExtras(extras);
    }
    if (!active()) return this.get(stopping);
    const ref = { id: stopping.id, key: req.key };
    return 'kind' in req ? this.forgetBackground(ref) : this.discard(ref);
  }
  async stop(p:{id:string;key?:string}) {
    const run = rpcRunner(this.run);
    const s = this.get(p), req = s.pending;
    if (!req) return s;
    if (p.key && p.key!==req.key) throw Error('回合已更新。');
    // The external call is ours: aborting it is the stop, and nothing else can still answer.
    if (req.dispatchKind === 'external') return this.discard({ id: p.id, key: req.key });
    if (!req.turnId && req.dispatchKind !== 'director') throw Error('未收到发送回执，请先检查原线程，必要时放弃本轮。');
    if (this.activeStops.has(req.key)) throw Error('正在停止本轮。');
    // Fence in-flight polls before the first await. An uncertain cancellation stays fenced on restart.
    const stopping = this.save({...s, pending:{...req, stopping:true}});
    this.activeStops.add(req.key);
    try {
      if (req.dispatchKind === 'director') return await this.stopDirector(stopping, run);
      const reply = await this.readPending(req, run);
      if (this.get(p).pending !== stopping.pending) return this.get(p);
      if (reply.status === 'running') {
        // Host 0.47.1 cancels by thread only. Check the active turn before dispatch and verify the receipt.
        if (reply.turn?.status !== 'running') throw Error('未确认活动回合，请查看原线程。');
        const ack = await run(['thread', 'cancel', req.thread]);
        check(ack, req.harness, req.thread);
        if (!ack.cancelled || ack.turnId !== req.turnId) throw Error('未确认停止，请查看原线程。');
      }
      return this.discard({id:p.id,key:req.key});
    } finally {
      this.activeStops.delete(req.key);
    }
  }
  discard(p:{id:string;key:string}) {
    const s=this.get(p);
    if (!s.pending || s.pending.key!==p.key) throw Error('回合已更新。');
    if (s.pending.dispatchKind === 'external') {
      this.externalRuns.abort(s.pending.key);
      return this.save({ ...s, pending: undefined });
    }
    if (s.pending.dispatchKind === 'director') {
      this.removeHandoff(s.pending);
      return this.save({ ...s, pending: undefined });
    }
    const bindings={...s.bindings};
    if (isThreadHarness(s.pending.harness)) delete bindings[s.pending.harness];
    return this.save({...s,bindings,pending:undefined});
  }
  // Rebase only inherited player snapshots after switching candidates, moving or deleting messages.
  // Bound the expanded size before a long run of standalone rows can duplicate a large state on disk.
  private syncPlayerStates(s: Story, start: number) {
    let remaining = 64 * 1024 * 1024;
    for (let i = start; i < s.floors.length; i++) {
      const floor = s.floors[i];
      if (!floor.userOnly || floor.userState) continue;
      const state = s.floors[i - 1]?.state ?? s.initState;
      if ((remaining -= jsonBytes(state)) < 0) throw Error('存档过大。');
      if (floor.state !== state) s.floors[i] = { ...floor, state };
    }
  }
  private saveFloors(next: Story, unchangedCount?: number, switching = false) {
    if (unchangedCount !== undefined) this.syncPlayerStates(next, unchangedCount);
    const saved = { ...next, pendingPlotPlan: undefined,
      ...(next.helperMessageVars && { helperMessageVars: retainedMessageVars(next, next.floors) }) };
    if (unchangedCount === undefined) return this.save(saved);
    const prefix = { ...saved, floors: saved.floors.slice(0, unchangedCount) };
    const change = switching ? { before: this.get(next), after: saved } : undefined;
    addons.syncAddonsAfterFloorChange(this.dir, prefix, this.opening(prefix), () => this.save(saved), change);
    return saved;
  }
  undo(p:Selection) {
    const s=this.idle(p);
    if (!s.floors.length) throw Error('无可回滚的楼层。');
    return this.rollback({ ...p, keepFloors: s.floors.length - 1 });
  }
  rollback(p: Revision & { keepFloors: number }) {
    const s = this.idle(p);
    const count = inRange(p.keepFloors, 0, s.floors.length - 1, '回滚楼层');
    return this.saveFloors({ ...s, revision: s.revision + 1, floors: s.floors.slice(0, count), bindings: {} }, count);
  }
  private replaceFloor(s: Story, index: number, floor: Floor, bindings: Story['bindings'] = {}) {
    const floors = s.floors.slice();
    floors[index] = floor;
    const next = { ...s, revision: s.revision + 1, floors, bindings };
    return bindings === s.bindings ? this.save(next) : this.saveFloors(next, index);
  }
  editFloor(p: Revision & { floorIndex: number; input: string; text: string }) {
    const s = this.idle(p);
    const i = inRange(p.floorIndex, 1, s.floors.length, '楼层') - 1;
    const floor = s.floors[i];
    const input = editedText(p.input, 64, '行动');
    if (floor.userOnly) {
      if (p.text !== '') throw Error('独立玩家消息只能修改行动。');
      return this.replaceFloor(s, i, { ...floor, input });
    }
    const body = narrative(editedText(p.text, 200, '正文'));
    const index = floor.activeCandidate ?? 0;
    const candidates = candidatesOf(floor).slice();
    candidates[index] = { ...candidates[index], ...body };
    return this.replaceFloor(s, i, activateCandidate({ ...floor, input }, candidates, index));
  }
  selectCandidate(p: Revision & { floorIndex: number; candidateIndex: number }) {
    const s = this.idle(p);
    const i = inRange(p.floorIndex, 1, s.floors.length, '楼层') - 1;
    const floor = s.floors[i];
    if (floor.userOnly) throw Error('独立玩家消息没有候选。');
    const candidates = candidatesOf(floor);
    const index = inRange(p.candidateIndex, 0, candidates.length - 1, '候选序号');
    if (index === (floor.activeCandidate ?? 0)) return s;
    const floors = s.floors.slice();
    floors[i] = activateCandidate(floor, candidates, index);
    return this.saveFloors({ ...s, revision: s.revision + 1, floors, bindings: {} }, i, true);
  }
  /**
   * Keeps floors out of what writers and planners are told, or lets them back in. Only the mark changes:
   * prose, state, tables and archives stay as they are. A bound thread still holds what it was sent.
   */
  setHidden(p: Revision & { floors: unknown; hidden: unknown }) {
    const s = this.idle(p);
    if (typeof p.hidden !== 'boolean') throw Error('隐藏状态无效。');
    const selected = floorNumbers(p.floors, s.floors.length);
    let changed = false;
    const floors = s.floors.map((floor, i) => {
      if (!selected.has(i + 1) || !!floor.hidden === p.hidden) return floor;
      changed = true;
      return withHidden(floor, p.hidden as boolean);
    });
    if (!changed) return s;
    // A pending plan was made from floors that now read differently.
    return this.save({ ...s, revision: s.revision + 1, floors, pendingPlotPlan: undefined });
  }
  patchState(p: Revision & { state: Story['initState'] }) {
    const s = this.idle(p);
    const state = checkedState(p.state);
    const floor = s.floors.at(-1);
    if (!floor) {
      const next = { ...s, revision: s.revision + 1, initState: state };
      this.checkInitialView(next, this.data);
      return this.save(next);
    }
    if (floor.userOnly) return this.replaceFloor(s, s.floors.length - 1, { ...floor, state, userState: true }, s.bindings);
    const index = floor.activeCandidate ?? 0;
    const candidates = candidatesOf(floor).slice();
    candidates[index] = { ...candidates[index], state };
    return this.replaceFloor(s, s.floors.length - 1, activateCandidate(floor, candidates, index), s.bindings);
  }
}

/** "3" or "1-10，12" as floor numbers, each one checked against the story before any range is walked. */
function floorNumbers(raw: unknown, total: number): Set<number> {
  const invalid = () => Error('请输入楼层或范围，例如 1-10，12。');
  if (typeof raw !== 'string' || raw.length > 256) throw invalid();
  // NFKC turns full-width digits, commas, spaces and tildes into their plain forms.
  const text = raw.normalize('NFKC').trim().replace(/\s*[-~〜]\s*/g, '-');
  const numbers = new Set<number>();
  for (const part of text.split(/[,\s]+/)) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) throw invalid();
    const ends = [Number(match[1]), Number(match[2] ?? match[1])].sort((a, b) => a - b);
    if (ends[0] < 1 || ends[1] > total) throw Error(total ? `楼层超出范围，本周目共 ${total} 楼。` : '本周目还没有楼层。');
    for (let n = ends[0]; n <= ends[1]; n++) numbers.add(n);
  }
  return numbers;
}

interface Context {
  dataDir: string;
  handle(method:string,handler:(params:unknown)=>unknown):void;
}

// The floors before `end` (0-based, exclusive) as the reader shows them, newest first until the
// budget runs out; the newest one always fits, so every page makes progress.
function floorItems(s: Story, scripts: RegexScript[], persona: string, books: Lorebook[], end: number, data: Library, budget = 640 * 1024 - 2) {
  const decorate = displayTemplates(s, books, persona, characterVariables(s, data));
  let depth = s.floors.slice(end).reduce((n, f) => n + floorMessages(f), 0);
  const floors = [];
  let hasRich = false;
  for (let i = end - 1; i >= 0; i--) {
    const floor = s.floors[i];
    const { text, input, harness, matchedLoreCount, durationMs, memorySummary } = floor;
    const user = floor.player ?? s.player;
    const display = floor.userOnly ? { displayText: '' } : renderDisplayText(decorate?.(i) ?? text, scripts,
      { ...macroContext(s, persona, undefined, i + 1), user }, {
        depth, richDisplay: s.richDisplayEnabled, unknownTagMode: s.unknownTagMode,
      });
    const { rich, ...action } = renderPlayerInput(input, scripts,
      { ...macroContext(s, persona, input, i), user }, depth + Number(!floor.userOnly), s.richDisplayEnabled);
    depth += floorMessages(floor);
    const candidates = candidatesOf(floor).map((c, index) => ({ index, harness: c.harness,
      ...(c.imported && { imported: true }), ...writerMetadata(c),
      ...(c.durationMs === undefined ? {} : { durationMs: c.durationMs }),
      ...(c.matchedLoreCount === undefined ? {} : { matchedLoreCount: c.matchedLoreCount }),
    }));
    // Imported reasoning sits beside the text; a reply's own thought tags are found in it.
    const thinking = [floor.reasoning, display.thinking].filter(Boolean).join('\n\n');
    const item = { text, input, harness, index: i + 1, ...(floor.userOnly && { userOnly: true }), ...display, ...(thinking && { thinking }),
      ...(floor.image && { image: floor.image }),
      ...(floor.imported && { imported: true }), ...writerMetadata(floor),
      ...(floor.hidden && { hidden: true }),
      ...(floor.player === undefined ? {} : { player: floor.player }),
      candidateIndex: floor.activeCandidate ?? 0, candidateCount: candidates.length, candidates,
      ...(memorySummary === undefined ? {} : { memorySummary }),
      ...(matchedLoreCount === undefined ? {} : { matchedLoreCount }),
      ...(durationMs === undefined ? {} : { durationMs }) };
    // Optional display data must never crowd a saved message out of the IPC page.
    const room: number = budget - jsonBytes(item) - (floors.length ? 1 : 0);
    if (room < 0 && floors.length) break;
    const extra = jsonBytes(action) - 1;
    const decorateInput = extra > 1 && extra <= room;
    budget = room - (decorateInput ? extra : 0);
    if (display.hasRichBlocks || rich) hasRich = true;
    const row = { ...item, ...(decorateInput && action) };
    if (decorateInput) decoratedFloors.add(row);
    floors.unshift(row);
  }
  return { floors, hasRich };
}

// The chapter record is optional: a chat or archive that fits without it still comes in.
function attachHistory(story: Story, history: PairedHistory | undefined, room: number) {
  if (history && jsonBytes(history) + 32 <= room) story.pairedHistory = history;
}
function attachGoals(story: Story, goals: PlotGoalRecord[] | undefined, room: number) {
  if (goals && jsonBytes(goals) + 32 <= room) story.plotGoals = goals;
}

// Keep the card, previous MVU snapshots and long archives out of the 2 MiB Host IPC channel.
function view(s: Story, data: Library, db: ReturnType<typeof addons.readTableDbState> | null = null,
  archive: addons.AnalyzerState | null = null) {
  const { customTemplateJson, ...tableDbConfig } = s.tableDbConfig;
  const { preset, persona, books, globalRegex } = resources(s, data);
  const scripts = resolveRegexScripts(globalRegex, preset, s.card);
  const opening = renderOpening(s, persona, books, characterVariables(s, data));
  const openingDisplay = renderDisplayText(opening, scripts, macroContext(s, persona, undefined, 0), {
    richDisplay: s.richDisplayEnabled, depth: s.floors.reduce((n, f) => n + floorMessages(f), 0),
    supplyStatusPlaceholder: false, unknownTagMode: s.unknownTagMode,
  });
  const { floors, hasRich } = floorItems(s, scripts, persona, books, s.floors.length, data);
  const hasRichDisplay = !!openingDisplay.hasRichBlocks || hasRich;
  const { card } = s;
  const embedded = card.embeddedLorebook;
  const personaAvatar = s.personaId === null ? undefined : data.personas.find(x => x.id === s.personaId)?.avatar;
  return {
    id: s.id, name: card.name, opening, player: s.player, revision: s.revision,
    ...(card.avatarImage && { avatarImage: card.avatarImage }),
    ...(personaAvatar && { personaAvatar }),
    dispatchMode: s.dispatchMode, writerRole: s.writerRole, writerModels: s.writerModels,
    directorMode: s.directorMode, subagentTier: s.subagentTier,
    sensitiveFilterConfig: s.sensitiveFilterConfig, promptPaddingConfig: s.promptPaddingConfig,
    chatVariables: s.chatVariables,
    ejsEnabled: s.ejsEnabled, richDisplayEnabled: s.richDisplayEnabled, hasRichDisplay,
    imageHosts: s.imageHosts ?? [],
    backgroundExecutor: s.backgroundExecutor, richBridgeEnabled: s.richBridgeEnabled, ...helperView(s, data, preset),
    ...(openingDisplay.displaySegments ? { openingSegments: openingDisplay.displaySegments } : {}),
    cardId: s.cardId, playthroughName: s.playthroughName, preferredHarness: s.preferredHarness,
    memoryLongTermMode: s.memoryLongTermMode, tableDbConfig, tableDbSummary: addons.tableDbStats(db),
    plotPlannerConfig: s.plotPlannerConfig, plotGoals: plotGoalsInfo(s), analyzerSettings: s.analyzerSettings,
    analyzerSummary: addons.analyzerSummary(s, archive), dueBackground: addons.computeDueBackground(s, db, archive, opening),
    ...(s.pendingPlotPlan && { pendingPlotPlan: s.pendingPlotPlan }),
    ...(s.backgroundJob && { backgroundJob: s.backgroundJob }),
    // Floors from this backend say whether their model was checked, so the reader may word it either way.
    modelCheck: true,
    memoryEnabled: s.memoryEnabled, recentFullFloors: s.recentFullFloors,
    historyFloors: s.historyFloors, summaryFloors: s.summaryFloors, summaryLength: s.summaryLength,
    summaryPrompt: s.summaryPrompt, presetSummary: s.presetSummary, layeredSummary: s.layeredSummary,
    ...(s.pairedHistory && { pairedHistoryInfo: pairedHistoryInfo(s) }),
    loreRecursion: s.loreRecursion, loreWholeWords: s.loreWholeWords,
    unknownTagMode: s.unknownTagMode,
    bindings: s.bindings, pending: s.pending ?? null, draft: s.draft ?? null,
    floors, state: s.floors.at(-1)?.state ?? s.initState,
    totalFloors: s.floors.length, hiddenFloorCount: s.floors.filter(f => f.hidden).length,
    personaId: s.personaId, personaDescription: persona,
    greetingIndex: s.greetingIndex, greetingCount: 1 + (card.alternateGreetings?.length ?? 0),
    presetId: s.presetId, lorebookIds: s.lorebookIds, helperChatLorebookId: s.helperChatLorebookId ?? null, authorsNote: s.authorsNote,
    authorsNoteEnabled: s.authorsNoteEnabled, authorsNoteDepth: s.authorsNoteDepth,
    authorsNoteRole: s.authorsNoteRole, authorsNoteInterval: s.authorsNoteInterval,
    embeddedLorebook: embedded ? {
      name: embedded.name, entryCount: embedded.entries.length, enabled: s.embeddedLorebookEnabled,
    } : null,
    cardMeta: {
      hasEjs: hasEjsInStory(s, data, { tableDbState: db, rubyLorebook: archive?.chatLorebook }),
      hasSystemPrompt: !!card.systemPrompt, hasPostHistory: !!card.postHistoryInstructions,
      regexCount: card.regexScripts?.length ?? 0,
    },
  };
}

export function activate(ctx: Context) {
  const studio = new Studio(ctx.dataDir);
  function register<T, R>(method: string, fn: (p: T) => R, project?: (value: R) => unknown) {
    ctx.handle(method, p => {
      const value = fn.call(studio, p as T);
      const result = project ? project(value) : value;
      return result instanceof Promise ? result.then(checkedResponse) : checkedResponse(result);
    });
  }
  // A large story and a large detail pane may fit separately but exceed the combined IPC limit.
  // The reader re-fetches a missing pane through its dedicated get RPC.
  function detailResponse<T extends { view: unknown; analyzer?: unknown; tabledb?: unknown; card?: unknown; lorebook?: unknown }>(result: T) {
    if (jsonBytes(result) < IPC_LIMIT) return result;
    const { analyzer, tabledb, card, lorebook, ...compact } = result;
    return compact;
  }
  function registerStory<T extends Ref, R>(method: string, fn: (p: T) => R, project?: (value: R) => unknown) {
    register(method, async (p: T) => {
      await studio.ensureEjsForStory(studio.get(p));
      const result = fn.call(studio, p);
      return project ? project(result) : result;
    });
  }
  register('library', studio.library);
  register('card.page', studio.cardPage);
  register('card.cover', studio.cacheCover);
  register('card.favorite', studio.setCardFavorite);
  register('externalApi.get', studio.getExternalApi);
  register('externalApi.save', studio.saveExternalApi);
  register('externalApi.testModels', studio.testExternalModels);
  register('helper.chunk', studio.helperChunk);
  registerStory('helper.vars', studio.helperVars);
  // A story that changed goes back as its view; a library-only write as a plain receipt.
  const storyOr = (value: unknown) => value && typeof value === 'object' && 'bindings' in value && 'card' in value
    ? studio.view(value as Story) : value;
  const storyOrAsync = async (value: unknown) => storyOr(await value);
  registerStory('helper.store', studio.helperStore, storyOr);
  registerStory('helper.messages', studio.helperMessages, storyOr);
  registerStory('helper.worldbook', studio.helperWorldbook, storyOrAsync);
  registerStory('helper.preset', studio.helperPreset, storyOr);
  registerStory('helper.library', studio.helperLibrary, storyOrAsync);
  register('helper.ejs', studio.helperEjs);
  register('helper.chatHistory', studio.helperChatHistory);
  registerStory('helper.request', studio.helperRequest);
  registerStory('helper.generate', studio.helperGenerate, storyOrAsync);
  register('helper.generateResult', studio.helperGenerateResult);
  register('helper.list', studio.helperList);
  register('helper.save', studio.saveHelper);
  register('helper.toggle', studio.toggleHelper);
  register('helper.delete', studio.deleteHelper);
  registerStory('story.toggleCardHelper', studio.toggleCardHelper);
  register('director.status', studio.directorStatus);
  register('director.setup', studio.setupDirector);
  register('defaults.save', studio.saveDefaults);
  register('available', studio.available);
  register('catalog', studio.catalog);
  register('gemini.status', studio.geminiStatus);
  register('gemini.setup', studio.geminiSetup);
  register('gemini.probe', studio.geminiProbe);
  register('tabledb.get', studio.getTableDb);
  for (const op of ['addRow', 'updateCell', 'toggleRowLock', 'deleteRow'] as const)
    registerStory('tabledb.' + op, (p: Revision & addons.RowEdit) => studio.editTable(p, op), detailResponse);
  register('tabledb.exportTemplate', studio.exportTemplate);
  const templateResult = (result: ReturnType<Studio['replaceTable']>) =>
    result.needsConfirm ? result : detailResponse(result);
  registerStory('tabledb.importTemplate', (p: Revision & Import & { confirmOverwrite?: boolean }) =>
    studio.replaceTable(p, false), templateResult);
  registerStory('tabledb.reset', (p: Revision & { useDefault?: boolean; confirmOverwrite?: boolean }) =>
    studio.replaceTable(p, true), templateResult);
  registerStory('tabledb.rollback', studio.rollbackTable, detailResponse);
  register('analyzer.get', studio.getAnalyzer);
  const analyzerResult = (s: Story) => detailResponse({ view: studio.view(s), analyzer: studio.getAnalyzer(s) });
  registerStory('analyzer.importConfig', (p: Revision & Import) => studio.analyzerConfig(p, false), analyzerResult);
  registerStory('analyzer.clearConfig', (p: Revision) => studio.analyzerConfig(p, true), analyzerResult);
  registerStory('analyzer.toggleEntry', (p: Revision & { uid: string; enabled: boolean }) => studio.editAnalyzer(p, false), detailResponse);
  registerStory('analyzer.deleteEntry', (p: Revision & { uid: string }) => studio.editAnalyzer(p, true), detailResponse);
  registerStory('analyzer.rollback', studio.rollbackAnalyzer, detailResponse);
  registerStory('qrf.clear', studio.clearPlan, s => studio.view(s));
  registerStory('goals.save', studio.saveGoals, s => studio.view(s));
  registerStory('goals.clear', studio.clearGoals, s => studio.view(s));
  const startResult = async (job: Promise<Story>) => {
    const view = studio.view(await job);
    return view.backgroundJob ? view : { skipped: true, reason: '没有到期任务。', view };
  };
  registerStory('tabledb.fillStart', studio.fillStart, startResult);
  registerStory('qrf.planStart', studio.planStart, async job => studio.view(await job));
  registerStory('analyzer.runStart', studio.runStart, startResult);
  registerStory('bg.sync', studio.syncBackground);
  registerStory('bg.stop', studio.stopBackground, async job => studio.view(await job));
  registerStory('bg.discard', studio.discardBackground, async job => studio.view(await job));
  registerStory('preview', studio.preview);
  registerStory('previewDetail', studio.previewDetail);
  const presetResult = (p: Preset) => ({ preset: presetSummary(p), ...studio.presetList() });
  const lorebookResult = (b: Lorebook) => ({ lorebook: lorebookSummary(b), ...studio.lorebookList() });
  const regexResult = (rules: Library['regexScripts']) => ({ added: rules.length, ...studio.regexList() });
  register('preset.import', studio.importPreset, presetResult);
  register('preset.savePrompt', (p: Ref) => studio.editPrompt(p, false), presetDetail);
  register('preset.deletePrompt', (p: Ref) => studio.editPrompt(p, true), presetDetail);
  register('preset.get', studio.getPreset, presetDetail);
  register('preset.togglePrompt', studio.togglePrompt, presetDetail);
  register('preset.delete', studio.deletePreset, () => studio.presetList());
  // Lorebooks up to 8 MiB can exceed a single 2 MiB Host IPC message; stream them via Downloads.
  const lorebookPayload = (detail: ReturnType<typeof lorebookDetail>) => {
    const json = JSON.stringify(detail);
    if (Buffer.byteLength(json) < IPC_LIMIT) return JSON.parse(json);
    return { chunked: true as const, ...studio.downloads.begin(json, 'lorebook.json') };
  };
  const sendLorebook = (book: Lorebook) => lorebookPayload(lorebookDetail(book));
  register('lorebook.import', studio.importLorebook, lorebookResult);
  register('lorebook.create', studio.createLorebook, lorebookResult);
  for (const op of ['save', 'delete'] as const)
    register('lorebook.' + op + 'Entry', (p: Ref & editors.EntryChange) => studio.editEntry(p, op), sendLorebook);
  register('lorebook.get', studio.getLorebook, sendLorebook);
  register('lorebook.toggleEntry', studio.toggleEntry, sendLorebook);
  register('lorebook.delete', studio.deleteLorebook, () => studio.lorebookList());
  register('lorebook.setGlobal', studio.setGlobalLorebook);
  register('persona.save', studio.savePersona, persona => ({ persona, ...studio.personaList() }));
  register('persona.activate', studio.activatePersona, () => studio.personaList());
  register('persona.delete', studio.deletePersona, () => studio.personaList());
  registerStory('persona.bind', async (p: Revision & { personaId: string | null }) => {
    // The view goes back either way, and the new persona's description may bring the first template.
    const story = studio.get(p);
    await studio.ensureEjsForStory(story);
    if (p.personaId !== null) await studio.ensureEjsForStory({ ...story, personaId: p.personaId });
    return studio.bindPersona(p);
  });
  register('regex.import', studio.importRegex, regexResult);
  register('regex.save', studio.saveRegex, rule => ({ rule, ...studio.regexList() }));
  register('regex.toggle', studio.toggleRegex, () => studio.regexList());
  register('regex.delete', studio.deleteRegex, () => studio.regexList());
  register('filter.preview', studio.filterPreview);
  for (const op of ['set', 'delete', 'clear'] as const)
    registerStory('vars.' + op, (p: Parameters<Studio['editVars']>[0]) => studio.editVars(p, op));
  register('card.get', studio.getCard);
  register('card.update', studio.editCard, async result => detailResponse(await result));
  register('card.lorebook.get', studio.getEmbedded, lorebookPayload);
  for (const op of ['save', 'toggle', 'delete'] as const)
    register('card.lorebook.' + op + 'Entry', (p: Revision & editors.EntryChange) => studio.editEmbedded(p, op),
      async result => detailResponse(await result));

  const uploads = new editors.Uploads();
  register('card.replacePreview', ({ id, uploadId }: { id: string; uploadId: string }) => {
    const { kind, data } = uploads.take(uploadId);
    return studio.previewReplacement(id, kind, data);
  });
  register('card.replace', studio.applyReplacement);
  register('upload.begin', uploads.begin.bind(uploads));
  register('upload.chunk', uploads.chunk.bind(uploads));
  register('upload.abort', uploads.abort.bind(uploads));
  type UploadParams = Partial<Revision & Pick<Create, 'player' | 'personaId'>> &
    { playthroughName?: string; name?: string; confirmOverwrite?: boolean; target?: 'card' | 'persona' };
  register('upload.commit', async ({ uploadId, params = {} }: { uploadId: string; params?: UploadParams }) => {
    const { kind, name, data } = uploads.take(uploadId);
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw Error('上传参数无效。');
    const file = { json: data, name: params.name ?? name };
    switch (kind) {
      case 'card_png':
      case 'card_json':
        return studio.createForHost({ ...(kind === 'card_png' ? { png: data } : { json: data }),
          player: params.player, personaId: params.personaId }, true);
      case 'lorebook': return lorebookResult(studio.importLorebook(file));
      case 'preset': return presetResult(studio.importPreset(file));
      case 'regex': return regexResult(studio.importRegex(file));
    }
    if (kind === 'avatar' && params.target === 'persona') return studio.attachAvatar(params, data);
    if (typeof params.id !== 'string' || typeof params.revision !== 'number') throw Error('请提供存档编号和版本。');
    const revision = { id: params.id, revision: params.revision };
    await studio.ensureEjsForBinding(revision);
    switch (kind) {
      case 'chat_jsonl':
        return studio.importChat({ ...revision, jsonl: data, playthroughName: params.playthroughName }, true);
      case 'story_archive':
        return studio.importArchive({ ...revision, json: data, playthroughName: params.playthroughName }, true);
      case 'tabledb_template':
        return templateResult(studio.replaceTable({ ...revision, ...file, confirmOverwrite: params.confirmOverwrite }, false));
      case 'ruby_config': return analyzerResult(studio.analyzerConfig({ ...revision, json: data }, false));
      case 'avatar': return studio.attachAvatar({ ...revision, target: 'card' }, data);
    }
  });
  register('create', studio.createForHost);
  register('story.configure', studio.configureForHost);
  function registerRun<T extends Ref, R>(method: string, fn: (p: T) => R) {
    register(method, async (p: T) => {
      await studio.ensureEjsForBinding(p);
      return fn.call(studio, p);
    });
  }
  registerRun('story.branch', studio.branch);
  register('story.delete', studio.deleteStory);
  registerStory('story.rollback', studio.rollback, s => studio.view(s));
  registerStory('floor.edit', studio.editFloor, s => studio.view(s));
  registerStory('floor.selectCandidate', studio.selectCandidate, s => studio.view(s));
  registerStory('floors.setHidden', studio.setHidden, s => studio.view(s));
  registerStory('state.patch', studio.patchState, s => studio.view(s));
  registerRun('story.importChat', studio.importChat);
  registerRun('story.importArchive', studio.importArchive);
  registerStory('story.export', studio.exportStory);
  registerStory('floors.page', studio.floorsPage);
  register('export.begin', studio.exportBegin);
  register('imageGen.save', studio.imageSettings);
  register('image.open', studio.imageOpen);
  registerStory('image.start', studio.imageStart, async job => studio.view(await job));
  registerStory('image.clear', studio.imageClear);
  // A picture small enough for one Host message; larger ones arrive through upload.* as 'avatar'.
  register('image.attach', (p: Parameters<Studio['attachAvatar']>[0] & { data?: unknown }) => {
    if (typeof p?.data !== 'string' || Buffer.byteLength(p.data) >= IPC_LIMIT - 64 * 1024)
      throw Error('图片过大，请使用分片上传。');
    return studio.attachAvatar(p, p.data);
  });
  register('export.chunk', (p: { downloadId: string; index: number }) => studio.downloads.chunk(p));
  register('export.abort', (p: { downloadId: string }) => studio.downloads.abort(p));
  registerStory('draft.commit', studio.commitDraft, s => studio.view(s));
  registerStory('draft.discard', studio.discardDraft, s => studio.view(s));
  registerStory('sync', async (p: Ref) => studio.view(await studio.sync(p, { recoverProtectedPaths: true })));
  for (const action of ['get','bind','start','regenerate','stop','discard','undo'] as const) {
    registerStory(action, async (params: Selection & {key:string}) => {
      if (action==='stop' && !params.key) throw Error('缺少回合标识。');
      return studio.view(await studio[action](params));
    });
  }
}
