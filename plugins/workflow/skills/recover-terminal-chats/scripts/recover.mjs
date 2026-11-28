#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { constants, createReadStream } from 'node:fs';
import { access, mkdtemp, opendir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, isAbsolute, join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { evidence, closeSignal } from './evidence.mjs';
import { pickSessions } from './picker.mjs';
import { ghosttyOpen } from './ghostty.mjs';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const idPattern = new RegExp('^' + uuid + '$', 'i');
const allProviders = ['codex', 'claude', 'agy'];
const cliNames = { codex: 'Codex CLI', claude: 'Claude CLI', agy: 'Antigravity CLI' };
const sessionName = {
  codex: new RegExp('^rollout-.+-(' + uuid + ')\\.jsonl$'),
  claude: new RegExp('^(' + uuid + ')\\.jsonl$'),
};
const codexSources = new Set(['cli', 'vscode', 'appServer', 'desktop', 'tui']);
const claudeSources = new Set(['cli', 'vscode', 'claude-desktop', 'desktop', 'tui']);
const help = `Usage (Node.js 20+, macOS/Ghostty for restore):
  recover-terminal-chats [pick] [--hours 24 | --since ISO_TIMESTAMP] [--provider codex|claude|agy] [--dry-run]
  recover-terminal-chats open-picker [--hours 24 | --since ISO_TIMESTAMP] [--provider codex|claude|agy] [--dry-run]
  recover-terminal-chats test-tab
  recover-terminal-chats scan [--hours 24 | --since ISO_TIMESTAMP] [--provider codex|claude|agy] [--exclude UUID]
  recover-terminal-chats restore --provider codex|claude|agy --id UUID [--id UUID ...] [--dry-run]
  recover-terminal-chats --help`;

function failure(message) {
  return new Error(message, { cause: 'public' });
}

const agyBase = () => process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity-cli');

const roots = () => {
  const codex = process.env.CODEX_HOME || join(homedir(), '.codex');
  const claude = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return {
    codex: [[join(codex, 'sessions'), 3], [join(codex, 'archived_sessions'), 0]],
    claude: [[join(claude, 'projects'), 1]],
    agy: [[join(agyBase(), 'brain'), 0]],
  };
};

async function loadAgyMetadata() {
  const base = agyBase();
  const byId = new Map();
  const unnamedHistory = [];
  try {
    const text = await readFile(join(base, 'history.jsonl'), 'utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      const workspace = typeof entry.workspace === 'string' ? entry.workspace : '';
      if (typeof entry.conversationId === 'string' && idPattern.test(entry.conversationId)) {
        const id = entry.conversationId.toLowerCase();
        const current = byId.get(id) ?? { cwd: '', interactive: false, excluded: false };
        current.interactive = true;
        if (workspace) current.cwd = workspace;
        byId.set(id, current);
      } else if (workspace && typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) && typeof entry.display === 'string') {
        const display = entry.display.replace(/\s+/g, ' ').trim();
        if (display) unnamedHistory.push({ workspace, timestamp: entry.timestamp, display });
      }
    }
  } catch {
    // History file absent or unreadable; rely on summary DB when available.
  }

  const dbPath = join(base, 'conversation_summaries.db');
  try {
    await access(dbPath, constants.R_OK);
    const sql = "SELECT conversation_id, workspace_uris, (title != '') AS has_title, nesting_depth, parent_conversation_id FROM conversation_summaries;";
    const out = execFileSync('/usr/bin/sqlite3', ['-cmd', 'PRAGMA query_only = ON;', '-cmd', '.timeout 2000', '-json', dbPath, sql], {
      encoding: 'utf8', timeout: 10000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const rows = JSON.parse(out.trim() || '[]');
    for (const row of rows) {
      if (typeof row?.conversation_id !== 'string' || !idPattern.test(row.conversation_id)) continue;
      const id = row.conversation_id.toLowerCase();
      const current = byId.get(id) ?? { cwd: '', interactive: false, excluded: false };
      const isChild = Number(row.nesting_depth) > 0 || Boolean(row.parent_conversation_id);
      if (isChild) current.excluded = true;
      else if (Boolean(row.has_title)) current.interactive = true;
      if (typeof row.workspace_uris === 'string') {
        try {
          const uris = JSON.parse(row.workspace_uris);
          if (Array.isArray(uris) && typeof uris[0] === 'string' && uris[0].startsWith('file://')) {
            current.cwd = fileURLToPath(uris[0]);
          }
        } catch {
          // Keep history workspace fallback if present.
        }
      }
      byId.set(id, current);
    }
  } catch {
    // Summary DB absent or unreadable; rely on history.jsonl metadata.
  }

  return { byId, unnamedHistory };
}

async function* discover(path, depth, provider, coverage) {
  let directory;
  try {
    directory = await opendir(path);
  } catch (error) {
    if (error.code !== 'ENOENT') coverage.unreadable++;
    return;
  }
  for await (const entry of directory) {
    const child = join(path, entry.name);
    if (provider === 'agy') {
      if (entry.isDirectory() && idPattern.test(entry.name)) {
        yield { path: join(child, '.system_generated', 'logs', 'transcript.jsonl'), id: entry.name.toLowerCase() };
      }
      continue;
    }
    if (entry.isDirectory() && depth > 0) {
      yield* discover(child, depth - 1, provider, coverage);
    } else if (entry.isFile()) {
      const match = sessionName[provider].exec(entry.name);
      if (match) yield { path: child, id: match[1].toLowerCase() };
    }
  }
}

function dialogue(role, content, blockType = 'text') {
  const body = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(block => block?.type === blockType && typeof block.text === 'string')
      .map(block => block.text).join('\n')
    : '';
  if (!body.trim()) return null;
  if (role === 'user' && /^(?:# AGENTS\.md instructions|<(?:environment_context|local-command-|command-(?:name|message|args)|task-notification|system-reminder|teammate-message|user-prompt-submit-hook))/i.test(body.trimStart())) return null;
  return body;
}

function newSession(candidate, provider) {
  return {
    id: candidate.id, provider, cwd: '', source: null, excluded: false,
    sawUser: false, first: null, user: [], assistant: [],
    activeAt: 0, closeRequested: false,
    closed: false, final: false, outcome: 'unknown', corrupt: false,
  };
}

function recordMessage(session, role, body, time, final, id) {
  if (!body) return;
  const recent = role === 'user' ? session.user : session.assistant;
  const item = { at: time, ...evidence(body), ...(id ? { messageId: id } : {}) };
  if (role === 'user') {
    session.sawUser = true;
    session.first ??= item;
    session.closed = false;
    session.final = false;
    session.outcome = 'awaiting reply';
    session.closeRequested = closeSignal(body, 'user');
    session.assistant = [];
  } else {
    if (!session.sawUser) return;
    if (final) {
      session.closed = closeSignal(body, 'assistant', session.closeRequested);
      session.final = true;
      session.outcome = 'reply saved';
    } else if (!session.final) {
      session.outcome = 'progress saved';
    }
  }
  session.activeAt = Math.max(session.activeAt, time);
  if (id && recent.at(-1)?.messageId === id) recent.pop();
  recent.push(item);
  if (recent.length > 3) recent.shift();
}

function codexRecord(session, record, time) {
  const data = record.payload ?? {};
  if (record.type === 'session_meta') {
    session.cwd = typeof data.cwd === 'string' ? data.cwd : '';
    session.source = codexSources.has(data.source) ? data.source : 'background';
    session.excluded = !codexSources.has(data.source) || Boolean(data.agent_path);
  } else if (record.type === 'turn_context' && typeof data.cwd === 'string') {
    session.cwd = data.cwd;
  } else if (record.type === 'response_item' && data.type === 'message') {
    if (data.role === 'user') recordMessage(session, 'user', dialogue('user', data.content, 'input_text'), time, false);
    if (data.role === 'assistant') recordMessage(session, 'assistant', dialogue('assistant', data.content, 'output_text'), time,
      data.phase === 'final_answer' || data.phase == null);
  } else if (record.type === 'event_msg' && session.sawUser) {
    if (data.type === 'turn_aborted') session.outcome = 'turn interrupted';
    if (data.type === 'task_started') session.outcome = 'turn started';
    if (['task_started', 'task_complete', 'turn_aborted', 'agent_message', 'agent_reasoning', 'exec_command_end', 'patch_apply_end'].includes(data.type)) {
      session.activeAt = Math.max(session.activeAt, time);
    }
  }
}

function claudeRecord(session, record, time) {
  if (record.sessionId !== session.id || record.isSidechain) return;
  if (typeof record.cwd === 'string') session.cwd = record.cwd;
  if (typeof record.entrypoint === 'string') {
    session.source = claudeSources.has(record.entrypoint) ? record.entrypoint : 'background';
    if (!claudeSources.has(record.entrypoint)) session.excluded = true;
  }
  if (record.isMeta || (record.type !== 'user' && record.type !== 'assistant')) return;
  const content = record.message?.content;
  const body = dialogue(record.type, content);
  const stop = record.message?.stop_reason;
  const assistant = record.type === 'assistant';
  const final = assistant && (stop === 'end_turn' || stop === 'stop_sequence');
  if (assistant && session.sawUser) session.activeAt = Math.max(session.activeAt, time);
  if (assistant && !body && final && session.assistant.length) {
    session.final = true;
    session.closed = session.assistant.at(-1).close;
    session.outcome = 'reply saved';
    return;
  }
  if (body) recordMessage(session, record.type, body, time, final, record.message?.id);
  if (assistant && body && session.assistant.length) {
    session.assistant.at(-1).close = closeSignal(body, 'assistant', session.closeRequested);
  }
}

function agyUserBody(content) {
  if (typeof content !== 'string') return null;
  const requests = [...content.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gi)]
    .map(match => match[1].trim()).filter(Boolean);
  if (requests.length) return dialogue('user', requests.join('\n'));
  const stripped = content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
  if (!stripped || /^<(?:SUBAGENT|SYSTEM_MESSAGE|BACKGROUND_TASK|SWARM|NOTIFICATION)\b/i.test(stripped)) return null;
  return dialogue('user', stripped);
}

function agyRecord(session, record, time, meta) {
  if (record.type === 'USER_INPUT') {
    const body = agyUserBody(record.content);
    if (!session.source) {
      const normalized = body ? body.replace(/\s+/g, ' ').trim() : '';
      const match = normalized ? meta?.unnamedHistory.find(entry =>
        (!session.cwd || entry.workspace === session.cwd)
        && Math.abs(entry.timestamp - time) <= 15000
        && (normalized.startsWith(entry.display) || entry.display.startsWith(normalized))) : null;
      if (match) {
        session.cwd ||= match.workspace;
        session.source = 'cli';
      } else {
        session.source = 'background';
        session.excluded = true;
        return;
      }
    }
    if (body) recordMessage(session, 'user', body, time, false);
  } else if (record.type === 'PLANNER_RESPONSE') {
    if (!session.sawUser) return;
    session.activeAt = Math.max(session.activeAt, time);
    if (record.status === 'ERROR' || record.status === 'CANCELLED' || record.error) {
      session.outcome = 'turn interrupted';
      return;
    }
    const hasTools = Array.isArray(record.tool_calls) && record.tool_calls.length > 0;
    const body = dialogue('assistant', record.content);
    const final = !hasTools && record.status === 'DONE';
    if (!final) {
      session.final = false;
      session.closed = false;
    }
    if (body) recordMessage(session, 'assistant', body, time, final);
    else if (hasTools) session.outcome = session.assistant.length ? 'progress saved' : 'turn started';
  } else if (record.type === 'ERROR_MESSAGE' && session.sawUser) {
    session.activeAt = Math.max(session.activeAt, time);
    session.outcome = 'turn interrupted';
  } else if (record.type === 'GENERIC' && session.sawUser) {
    session.activeAt = Math.max(session.activeAt, time);
    if (record.status === 'RUNNING' && !session.final) session.outcome = 'progress saved';
  }
}

async function inspect(candidate, provider, coverage, meta) {
  const session = newSession(candidate, provider);
  if (provider === 'agy') {
    const info = meta?.byId.get(candidate.id);
    if (info?.excluded) {
      session.source = 'background';
      session.excluded = true;
      return session;
    }
    if (info?.cwd) session.cwd = info.cwd;
    if (info?.interactive) session.source = 'cli';
  }
  const input = createReadStream(candidate.path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW, encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        session.corrupt = true;
        continue;
      }
      if (!record || typeof record !== 'object') continue;
      const rawTime = provider === 'agy' ? record.created_at : record.timestamp;
      const time = typeof rawTime === 'string' ? Date.parse(rawTime) : 0;
      if (!Number.isFinite(time)) continue;
      if (provider === 'codex') codexRecord(session, record, time);
      else if (provider === 'claude') claudeRecord(session, record, time);
      else agyRecord(session, record, time, meta);
      if (session.excluded) break;
    }
    if (provider === 'agy' && !session.source) {
      session.source = 'background';
      session.excluded = true;
    }
    return session;
  } catch (error) {
    if (!(provider === 'agy' && error.code === 'ENOENT')) coverage.unreadable++;
    return null;
  } finally {
    lines.close();
    input.destroy();
  }
}

function project(cwd) {
  if (!cwd) return 'Unknown workspace';
  const parts = cwd.split(sep).filter(Boolean);
  const wtIndex = parts.findIndex((part, index) => part === 'worktrees' && (index === 0 || parts[index - 1] === '.claude'));
  if (wtIndex >= 2 && parts[wtIndex - 1] === '.claude') return parts[wtIndex - 2];
  if (parts.length >= 3 && (parts.at(-2) === 'apps' || parts.at(-2) === 'packages')) return parts.at(-3);
  return basename(cwd) || 'Unknown workspace';
}

function safeEvidence(item) {
  if (!item) return null;
  return { topics: item.topics, references: item.references, signals: item.signals };
}

function publicSession(session) {
  return {
    id: session.id, provider: session.provider, project: project(session.cwd),
    lastActivity: new Date(session.activeAt).toISOString(),
    status: session.outcome, closingQuestionPending: session.closeRequested && !session.closed,
    partialRecord: session.corrupt,
    firstRequest: safeEvidence(session.first),
    recentRequests: session.user.filter(item => item !== session.first).map(safeEvidence),
    latestAssistant: session.assistant.map(safeEvidence),
  };
}

async function scan(values) {
  const end = Date.now();
  const hours = Number(values.hours ?? '24');
  const cutoff = values.since ? Date.parse(values.since) : end - hours * 3600000;
  if (!Number.isFinite(cutoff) || cutoff > end || (values.hours && values.since)
      || (values.hours && (!Number.isFinite(hours) || hours <= 0))) {
    throw failure('Supply a positive --hours value or one valid past --since timestamp.');
  }
  const sessions = [];
  const counts = {};
  for (const provider of values.provider ? [values.provider] : allProviders) {
    const coverage = { candidates: 0, background: 0, closed: 0, withoutRecentDialogue: 0, excluded: 0, unreadable: 0, included: 0 };
    counts[provider] = coverage;
    const meta = provider === 'agy' ? await loadAgyMetadata() : null;
    const seen = new Set();
    for (const [root, depth] of roots()[provider]) {
      for await (const candidate of discover(root, depth, provider, coverage)) {
        if (seen.has(candidate.id)) continue;
        let info;
        try {
          info = await stat(candidate.path);
        } catch (error) {
          if (!(provider === 'agy' && error.code === 'ENOENT')) coverage.unreadable++;
          continue;
        }
        if (info.mtimeMs < cutoff - 1000) continue;
        seen.add(candidate.id);
        coverage.candidates++;
        if (values.exclude.includes(candidate.id)) {
          coverage.excluded++;
          continue;
        }
        const session = await inspect(candidate, provider, coverage, meta);
        if (!session) continue;
        if (session.excluded) coverage.background++;
        else if (!session.sawUser || session.activeAt < cutoff || session.activeAt > end) coverage.withoutRecentDialogue++;
        else if (session.closed) coverage.closed++;
        else {
          sessions.push(publicSession(session));
          coverage.included++;
        }
      }
    }
  }
  sessions.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return { since: new Date(cutoff).toISOString(), through: new Date(end).toISOString(), counts, sessions };
}

async function findSessions(provider, ids) {
  const pending = new Set(ids);
  const result = new Map();
  const coverage = { unreadable: 0 };
  const meta = provider === 'agy' ? await loadAgyMetadata() : null;
  for (const [root, depth] of roots()[provider]) {
    for await (const candidate of discover(root, depth, provider, coverage)) {
      if (!pending.has(candidate.id)) continue;
      const session = await inspect(candidate, provider, coverage, meta);
      if (!session) continue;
      result.set(candidate.id, session);
      pending.delete(candidate.id);
      if (pending.size === 0) return result;
    }
  }
  return result;
}

async function executable(provider) {
  const paths = (process.env.PATH || '').split(delimiter).filter(isAbsolute);
  paths.push(join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin');
  for (const path of new Set(paths)) {
    const file = join(path, provider);
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return file;
    } catch {
      // Try the next installation.
    }
  }
  throw failure((cliNames[provider] ?? provider) + ' was not found.');
}

async function prepareTargets(selected) {
  const providers = new Map();
  for (const provider of new Set(selected.map(item => item.provider))) {
    const ids = selected.filter(item => item.provider === provider).map(item => item.id);
    const sessions = await findSessions(provider, ids);
    const binary = await executable(provider).catch(error => {
      if (error.cause !== 'public') throw error;
      return null;
    });
    providers.set(provider, { sessions, binary });
  }

  const targets = [];
  for (const { id, provider } of selected) {
    const { sessions, binary } = providers.get(provider);
    const session = sessions.get(id);
    const projectName = session ? project(session.cwd) : undefined;
    const item = { id, provider, project: projectName };
    if (!session?.sawUser || session.excluded) {
      targets.push({ ...item, status: 'interactive session unavailable' });
      continue;
    }
    if (!binary) {
      targets.push({ ...item, status: 'CLI executable unavailable' });
      continue;
    }
    let cwd;
    try {
      if (!isAbsolute(session.cwd)) throw new Error();
      cwd = await realpath(session.cwd);
      if (!(await stat(cwd)).isDirectory()) throw new Error();
    } catch {
      targets.push({ ...item, status: 'saved working directory unavailable' });
      continue;
    }
    const verb = provider === 'codex' ? 'resume' : '--resume';
    targets.push({ ...item, cwd, argv: [binary, verb, id] });
  }
  return targets;
}

const opened = status => status === 'tab opened' || status === 'tab opened in a new window';
const successful = status => status === 'ready' || opened(status);

async function restore(selected, dryRun) {
  const targets = await prepareTargets(selected);
  const results = [];
  let stopLaunching = false;
  for (const { id, provider, project, cwd, argv, status } of targets) {
    const item = { id, provider, project };
    if (status) {
      results.push({ ...item, status });
      continue;
    }
    if (dryRun) {
      results.push({ ...item, status: 'ready' });
      continue;
    }
    if (stopLaunching) {
      results.push({ ...item, status: 'not attempted after Ghostty launch failure' });
      continue;
    }
    const result = ghosttyOpen(cwd, argv);
    results.push({ ...item, ...result });
    // An error can arrive after a tab was created. Leave retries to the caller.
    stopLaunching = !opened(result.status);
  }
  if (results.some(item => !successful(item.status))) process.exitCode = 1;
  return results;
}

async function testTab() {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'ghostty-recovery-probe-')));
  const marker = join(temp, '.test-result');
  const probe = 'if [ "$(pwd -P)" = "$1" ]; then printf ok; else printf wrong-directory; fi > "$2"';
  try {
    const result = ghosttyOpen(temp, ['/bin/sh', '-c', probe, 'ghostty-recovery-test', temp, marker], 'probe');
    if (!opened(result.status)) throw failure(result.reason);
    for (let i = 0; i < 20; i++) {
      const outcome = await readFile(marker, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      if (outcome === 'wrong-directory') throw failure('Ghostty ran the test command in a different working directory.');
      if (outcome === 'ok') {
        console.log('Ghostty opened a tab in the existing window and ran the test command in its working directory.');
        return;
      }
      await delay(250);
    }
    throw failure('Ghostty opened the tab, but the startup command did not report a result.');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function excludeCurrentChat(values) {
  for (const key of ['CODEX_THREAD_ID', 'CLAUDE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID']) {
    const id = process.env[key];
    if (idPattern.test(id ?? '')) values.exclude.push(id.toLowerCase());
  }
}

async function run() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean' }, provider: { type: 'string' }, hours: { type: 'string' }, since: { type: 'string' },
    exclude: { type: 'string', multiple: true, default: [] }, id: { type: 'string', multiple: true, default: [] },
    'dry-run': { type: 'boolean' },
  } });
  if (values.help) {
    console.log(help);
    return;
  }
  const [action = 'pick'] = positionals;
  if (positionals.length > 1 || !['pick', 'open-picker', 'scan', 'restore', 'test-tab'].includes(action)
      || (values.provider && !allProviders.includes(values.provider))
      || [...values.id, ...values.exclude].some(id => !idPattern.test(id))) throw failure(help);
  values.id = [...new Set(values.id.map(id => id.toLowerCase()))];
  values.exclude = values.exclude.map(id => id.toLowerCase());

  if (action === 'test-tab') {
    if (values.provider || values.id.length || values.hours || values.since || values.exclude.length || values['dry-run']) {
      throw failure(help);
    }
    await testTab();
    return;
  }

  if (action === 'restore') {
    if (!values.provider || !values.id.length || values.hours || values.since || values.exclude.length) throw failure(help);
    const dryRun = Boolean(values['dry-run']);
    const results = await restore(values.id.map(id => ({ id, provider: values.provider })), dryRun);
    console.log(JSON.stringify({ provider: values.provider, dryRun, requested: values.id.length, results }));
    return;
  }

  if (values.id.length || (action === 'scan' && values['dry-run'])) throw failure(help);
  excludeCurrentChat(values);
  if (action === 'scan') {
    console.log(JSON.stringify(await scan(values)));
    return;
  }

  if (action === 'open-picker') {
    const argv = [process.execPath, fileURLToPath(import.meta.url), 'pick'];
    for (const name of ['provider', 'since', 'hours']) {
      if (values[name]) argv.push('--' + name, values[name]);
    }
    for (const id of new Set(values.exclude)) argv.push('--exclude', id);
    if (values['dry-run']) argv.push('--dry-run');
    const result = ghosttyOpen(process.cwd(), argv);
    if (!opened(result.status)) throw failure(result.reason);
    console.log('Recovery picker ' + result.status + ' in Ghostty.');
    return;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw failure('Run recover-terminal-chats in a Ghostty terminal to use the picker.');
  }
  console.log('Finding recent Codex, Claude Code, and Antigravity chats…');
  const report = await scan(values);
  if (!report.sessions.length) {
    console.log('No chats without a formal closing handoff in this time window.');
    return;
  }
  const selected = await pickSessions(report.sessions);
  if (!selected.length) return;
  const results = await restore(selected, Boolean(values['dry-run']));
  for (const { id, provider, status, reason } of results) {
    console.log([provider, id, status, reason].filter(Boolean).join(' | '));
  }
}

try {
  await run();
} catch (error) {
  console.error(error.cause === 'public' ? error.message : 'Recovery could not read the session store or launch Ghostty.');
  process.exitCode = 1;
}
