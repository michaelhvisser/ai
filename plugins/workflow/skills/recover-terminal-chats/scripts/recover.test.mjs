import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { closeSignal } from './evidence.mjs';

const helper = fileURLToPath(new URL('./recover.mjs', import.meta.url));
const mark = 'fake-api-secret-SYNTHETIC-ONLY-566403';
const fixtureId = number => '019affff-aaaa-7aaa-8aaa-' + String(number).padStart(12, '0');
const timestamp = new Date(Date.now() - 1800000).toISOString();
const message = (role, value, phase = 'final_answer') => ({
  type: 'response_item',
  payload: { type: 'message', role, phase, content: [{
    type: role === 'user' ? 'input_text' : 'output_text', text: value,
  }] },
});

test('closing requires an explicit ask, a positive reply, or a wrap-up stamp', () => {
  assert.equal(closeSignal('Can I close this chat?', 'user'), true);
  assert.equal(closeSignal('Good to close this chat?', 'user'), true);
  assert.equal(closeSignal('Am I good to close this chat?', 'user'), true);
  assert.equal(closeSignal('Can I close the session?', 'assistant'), true);
  assert.equal(closeSignal('Can I close this chat? Here are the logs.', 'assistant'), false);
  assert.equal(closeSignal('Yes. Closing is fine.', 'assistant', true), true);
  assert.equal(closeSignal("Yes—all clean. You're good to close this chat!", 'assistant', true), true);
  assert.equal(closeSignal("Yes, it's safe to close this chat.", 'assistant'), true);
  assert.equal(closeSignal('Yes, you can close this chat.', 'assistant'), true);
  assert.equal(closeSignal('Not yet. Please keep it open.', 'assistant', true), false);
  assert.equal(closeSignal('Not good to close this chat yet.', 'assistant', true), false);
  assert.equal(closeSignal('> Can I close this chat?', 'assistant'), false);
  assert.equal(closeSignal('Everything verified.\n\nWRAP_UP_STATUS: CLOSED', 'assistant'), true);
  assert.equal(closeSignal('Still waiting on CI.\n\nWRAP_UP_STATUS: OPEN', 'assistant', true), false);
  assert.equal(closeSignal('Example:\n```\nWRAP_UP_STATUS: CLOSED\n```', 'assistant'), false);
  assert.equal(closeSignal('> WRAP_UP_STATUS: CLOSED', 'assistant'), false);
});

test('scan projects all three stores without exposing source text, paths, or tool output', t => {
  const root = mkdtempSync(join(tmpdir(), 'terminal-chat-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, mark, 'example-app');
  mkdirSync(cwd, { recursive: true });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const name of ['codex', 'claude', 'agy']) {
    writeFileSync(join(bin, name), '#!/bin/sh\nexit 33\n', { mode: 0o700 });
  }
  const env = {
    ...process.env,
    CODEX_HOME: join(root, 'codex'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    ANTIGRAVITY_APP_DATA_DIR: join(root, 'agy'),
    PATH: bin,
  };
  delete env.CODEX_THREAD_ID;
  delete env.CLAUDE_SESSION_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  function fixture(path, rows) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map(row => JSON.stringify({ timestamp, ...row })).join('\n') + '\n');
  }
  function codex(n, rows, source = 'cli', archived = false) {
    const folder = archived ? 'archived_sessions' : 'sessions/2026/01/01';
    fixture(join(env.CODEX_HOME, folder, 'rollout-2026-01-01T01-00-00-' + fixtureId(n) + '.jsonl'), [
      { type: 'session_meta', payload: { id: fixtureId(n), cwd, source } },
      ...rows,
    ]);
  }
  function claude(n, rows, extra = {}) {
    const id = fixtureId(n);
    fixture(join(env.CLAUDE_CONFIG_DIR, 'projects', 'example', id + '.jsonl'),
      rows.map(([role, text, stop_reason]) => ({
        sessionId: id, cwd, entrypoint: 'cli', type: role, ...extra, message: { content: [{ type: 'text', text }], stop_reason },
      })));
  }
  const agyHistory = [];
  const agyDbRows = [];
  function agy(n, rows, { title = 'Session title', depth = 0, parent = '', inHistory = true, unnamedHistory = false } = {}) {
    const id = fixtureId(n);
    const path = join(env.ANTIGRAVITY_APP_DATA_DIR, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map((row, index) => JSON.stringify({ step_index: index, status: 'DONE', created_at: timestamp, ...row })).join('\n') + '\n');
    if (inHistory) agyHistory.push({ display: 'prompt ' + mark, timestamp: Date.parse(timestamp), workspace: cwd, conversationId: id });
    if (unnamedHistory) agyHistory.push({ display: unnamedHistory, timestamp: Date.parse(timestamp) + 2000, workspace: cwd });
    agyDbRows.push([id, JSON.stringify([pathToFileURL(cwd).href]), title, depth, parent]);
  }
  codex(1, [
    message('user', 'Fix workflow sync failure APP-112. Password ' + mark),
    message('assistant', 'Working on workflow replay', 'commentary'),
    { type: 'response_item', payload: { type: 'function_call_output', output: 'PR #981234 ' + mark } },
    { type: 'event_msg', payload: { type: 'turn_aborted' } },
  ]);
  codex(2, [message('user', 'Review migration'), message('assistant', 'Can I close this chat?')]);
  codex(3, [message('user', 'Update frontend')], 'exec');
  codex(4, [message('user', 'Can I close this chat?')], 'cli', true);
  codex(5, [message('user', 'Can I close this chat?'), message('assistant', 'Yes.'), message('user', 'Review new changes')]);
  claude(6, [['user', 'Check Ghostty chat recovery ' + mark], ['assistant', 'Still working on it', 'tool_use']]);
  claude(7, [['user', 'Can I close this chat?'], ['assistant', 'Yes, you can close this chat.', 'end_turn']]);
  claude(8, [['user', 'Update scripts']], { entrypoint: 'sdk-cli' });
  claude(9, [['user', 'Update scripts']], { isSidechain: true });
  agy(10, [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nFix queue worker ENG-42 ' + mark + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Inspecting worker queue' },
    { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'Subagent finished' },
    { source: 'MODEL', type: 'GENERIC', content: 'PR #981234 ' + mark },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }] },
  ]);
  agy(11, [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nWrap up this chat\n</USER_REQUEST>' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'All checks green.\n\nWRAP_UP_STATUS: CLOSED' },
  ]);
  agy(12, [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nSubagent task\n</USER_REQUEST>' },
  ], { title: '', depth: 1, parent: fixtureId(10), inHistory: false });
  agy(13, [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nHeadless print prompt\n</USER_REQUEST>' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Done' },
  ], { title: '', inHistory: false });
  agy(14, [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nCheck Ghostty chat recovery ' + mark + '\n</USER_REQUEST>' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'ERROR', error: 'crashed' },
  ], { title: '', inHistory: false, unnamedHistory: 'Check Ghostty chat recovery ' + mark });
  mkdirSync(env.ANTIGRAVITY_APP_DATA_DIR, { recursive: true });
  writeFileSync(join(env.ANTIGRAVITY_APP_DATA_DIR, 'history.jsonl'), agyHistory.map(row => JSON.stringify(row)).join('\n') + '\n');
  const sqlEscape = value => "'" + String(value).replaceAll("'", "''") + "'";
  const schemaAndRows = [
    'CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT "", workspace_uris text NOT NULL DEFAULT "[]", nesting_depth integer NOT NULL DEFAULT 0, parent_conversation_id text NOT NULL DEFAULT "");',
    ...agyDbRows.map(([id, uris, title, depth, parent]) =>
      `INSERT INTO conversation_summaries (conversation_id, workspace_uris, title, nesting_depth, parent_conversation_id) VALUES (${sqlEscape(id)}, ${sqlEscape(uris)}, ${sqlEscape(title)}, ${depth}, ${sqlEscape(parent)});`),
  ].join('\n');
  const dbInit = spawnSync('/usr/bin/sqlite3', [join(env.ANTIGRAVITY_APP_DATA_DIR, 'conversation_summaries.db')], { input: schemaAndRows, encoding: 'utf8' });
  assert.equal(dbInit.status, 0);
  function run(...args) {
    const result = spawnSync(process.execPath, [helper, ...args], { env, encoding: 'utf8' });
    assert.equal(result.stdout.includes(mark), false);
    assert.equal(result.stderr.includes(mark), false);
    assert.equal(result.stdout.includes('981234'), false);
    return result;
  }
  const scan = run('scan', '--hours', '1');
  assert.equal(scan.status, 0);
  const audit = JSON.parse(scan.stdout);
  const byId = new Map(audit.sessions.map(session => [session.id, session]));
  assert.deepEqual([...byId.keys()].sort(), [1, 4, 5, 6, 10, 14].map(fixtureId));
  assert.equal(byId.get(fixtureId(1)).project, 'example-app');
  assert.deepEqual(byId.get(fixtureId(1)).firstRequest.references, ['APP-112']);
  assert.equal(byId.get(fixtureId(1)).status, 'turn interrupted');
  assert.equal(byId.get(fixtureId(4)).closingQuestionPending, true);
  assert.deepEqual(byId.get(fixtureId(10)).firstRequest.references, ['ENG-42']);
  assert.equal(byId.get(fixtureId(10)).status, 'progress saved');
  assert.equal(byId.get(fixtureId(14)).status, 'turn interrupted');
  assert.equal(audit.counts.codex.closed, 1);
  assert.equal(audit.counts.claude.closed, 1);
  assert.equal(audit.counts.agy.closed, 1);
  assert.equal(audit.counts.agy.background, 2);
  assert.equal(JSON.parse(run('scan', '--exclude', fixtureId(1)).stdout).counts.codex.excluded, 1);
  const selfExcluded = spawnSync(process.execPath, [helper, 'scan', '--provider', 'agy', '--hours', '1'], {
    env: { ...env, ANTIGRAVITY_CONVERSATION_ID: fixtureId(10) }, encoding: 'utf8',
  });
  assert.equal(selfExcluded.status, 0);
  assert.equal(JSON.parse(selfExcluded.stdout).counts.agy.excluded, 1);
  for (const [provider, number] of [['codex', 1], ['claude', 6], ['agy', 10]]) {
    const restore = run('restore', '--provider', provider, '--id', fixtureId(number), '--dry-run');
    assert.equal(restore.status, 0);
    assert.equal(JSON.parse(restore.stdout).results[0].status, 'ready');
  }
  assert.equal(run('restore', '--provider', 'codex', '--id', fixtureId(3), '--dry-run').status, 1);
  assert.equal(run('restore', '--provider', 'agy', '--id', fixtureId(12), '--dry-run').status, 1);
  assert.equal(run('restore', '--provider', 'claude', '--id', '$(fake)').status, 1);
});
