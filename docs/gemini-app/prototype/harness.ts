// Real-card test bench: drives the production Studio director/subagent path on a COPY of the
// tavern data dir. A fake CodexHost runner stands in for the director; Gemini (via MCP) plays the
// native subagent by writing outFile. Nothing here touches the live data dir or real threads.
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Studio } from '../../../dist/host-extension/backend.mjs';
type Runner = (args: string[], input?: string, timeoutMs?: number) => Promise<any>;

const [cmd, root, storyId, ...rest] = process.argv.slice(2);
if (!cmd || !root) throw Error('usage: harness <init|dispatch|complete|show> <root> [storyId] [input]');
const data = join(root, 'data'), chd = join(root, 'codexhost'), fake = join(root, 'fake-director.json');
const DIRECTOR = 'fake-director-thread';

if (cmd === 'init') {
  if (existsSync(data)) throw Error('already initialised: ' + data);
  cpSync(join(homedir(), '.codexhost/host-extension-data/tavern-studio'), data, { recursive: true });
  const roles = join(homedir(), '.codexhost/roles');
  if (existsSync(roles)) cpSync(roles, join(chd, 'roles'), { recursive: true });
  const libFile = join(data, 'library-v1.json');
  const lib = JSON.parse(readFileSync(libFile, 'utf8'));
  lib.director = { ...(lib.director ?? {}), thread: DIRECTOR, harness: 'antigravity', createdAt: Date.now() };
  writeFileSync(libFile, JSON.stringify(lib), { mode: 0o600 });
  writeFileSync(fake, JSON.stringify({ n: 0, key: '' }));
  console.log('initialised', data);
  process.exit(0);
}

const state = () => JSON.parse(readFileSync(fake, 'utf8')) as { n: number; key: string };
const run: Runner = async (args, input) => {
  const st = state();
  const base = { threadId: DIRECTOR, harnessId: 'antigravity', pendingQuestions: [] };
  if (args[0] === 'thread' && args[1] === 'read') return {
    ...base, status: 'completed', turn: { turnId: 't' + st.n, status: 'completed' },
    result: { availability: 'available', text: st.key ? `[TAVERN_SUBAGENT_DONE] turnKey=${st.key} status=completed` : '导演就绪' },
  };
  if (args[0] === 'thread' && args[1] === 'send') {
    const key = /turnKey=(\S+)/.exec(input ?? '')?.[1] ?? '';
    writeFileSync(fake, JSON.stringify({ n: st.n + 1, key }));
    console.error('[director directive]', (input ?? '').split('\n')[0]);
    return { ...base, turnId: 't' + (st.n + 1), status: 'running' };
  }
  throw Error('unexpected CLI call: ' + args.join(' '));
};

const studio = new Studio(data, run, chd);
const story = () => (studio as any).get({ id: storyId });

if (cmd === 'dispatch') {
  const s = story();
  const regen = rest[0] === '--regen';
  const p = { id: s.id, revision: s.revision, input: regen ? undefined : rest.join(' '), harness: 'antigravity',
    dispatchMode: 'director', directorMode: 'subagent', subagentTier: 'inherit' };
  const saved = await (regen ? studio.regenerate(p as any) : studio.start(p as any));
  const pend = saved.pending;
  const task = join(data, 'handoff', pend.handoffFile);
  console.log(JSON.stringify({ key: pend.key, taskFile: task, outFile: join(data, 'handoff', pend.outputFile),
    taskBytes: readFileSync(task).length, floors: saved.totalFloors ?? s.floors.length }));
} else if (cmd === 'complete') {
  const s = story();
  const before = s.floors.at(-1)?.state ?? s.initState;
  const v: any = await studio.sync({ id: s.id } as any);
  const after = story();
  const last = after.floors.at(-1);
  const changed = Object.keys({ ...before, ...(last?.state ?? {}) })
    .filter(k => JSON.stringify(before?.[k]) !== JSON.stringify(last?.state?.[k]));
  console.log(JSON.stringify({ floors: after.floors.length, pending: !!after.pending,
    draft: after.draft ? after.draft.reason : null, textChars: last ? [...last.text].length : 0,
    memorySummary: last?.memorySummary?.slice(0, 80) ?? null, stateKeysChanged: changed, view: !!v }));
} else if (cmd === 'show') {
  const s = story();
  console.log(JSON.stringify({ floors: s.floors.length, pending: s.pending ?? null, draft: s.draft?.reason ?? null,
    last: s.floors.at(-1)?.text?.slice(0, 400) ?? null }, null, 1));
} else throw Error('unknown command ' + cmd);
