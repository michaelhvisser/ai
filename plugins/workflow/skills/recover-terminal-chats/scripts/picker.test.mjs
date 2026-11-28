import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { pickSessions } from './picker.mjs';

function startPicker() {
  const sessions = Array.from({ length: 54 }, (_, index) => ({
    id: 'session-' + (index + 1),
    provider: index % 2 ? 'claude' : 'codex',
    project: 'Fixture',
    lastActivity: '2026-11-21T00:00:00Z',
    status: 'reply saved',
    firstRequest: { topics: ['Chat ' + (index + 1)], references: [] },
    recentRequests: [],
    latestAssistant: [],
  }));
  const input = new PassThrough();
  input.setRawMode = value => { input.isRaw = value; };
  const output = new EventEmitter();
  output.rows = 54;
  output.columns = 100;
  output.write = frame => { output.frame = frame; };
  const result = pickSessions(sessions, input, output);
  const key = (name, value = undefined) => input.emit('keypress', value, { name });
  return { result, key, output };
}

test('Select All marks all 54 chats across pages', async () => {
  const { result, key, output } = startPicker();
  key('a', 'a');
  const selected = output.frame.includes('54 selected');
  key('return');

  assert.equal(selected, true);
  assert.deepEqual((await result).map(row => row.id),
    Array.from({ length: 54 }, (_, index) => 'session-' + (index + 1)));
});

test('Select All toggles every match and preserves selections outside the filter', async () => {
  const { result, key, output } = startPicker();
  key('space', ' ');
  key('/', '/');
  for (const character of 'claude') key(character, character);
  key('return');
  key('a', 'a');
  const selected = output.frame.includes('28 selected');
  key('a', 'a');
  const deselected = output.frame.includes('1 selected');
  key('return');

  assert.equal(selected, true);
  assert.equal(deselected, true);
  assert.deepEqual((await result).map(row => row.id), ['session-1']);
});

test('Page Up and Page Down move the visible range by a full page', async () => {
  const { result, key, output } = startPicker();
  key('end');
  const last = output.frame.includes('Showing rows 40–54 of 54');
  key('pageup');
  const previousPage = output.frame.includes('Showing rows 25–39 of 54');
  key('pagedown');
  const returned = output.frame.includes('Showing rows 40–54 of 54');
  key('escape');

  assert.ok(last);
  assert.ok(previousPage);
  assert.ok(returned);
  assert.deepEqual(await result, []);
});

test('Picker displays Antigravity provider and matches both agy and antigravity filters', async () => {
  const sessions = [
    {
      id: 'session-agy',
      provider: 'agy',
      project: 'Fixture',
      lastActivity: '2026-11-28T00:00:00Z',
      status: 'progress saved',
      firstRequest: { topics: ['Chat recovery'], references: [] },
      recentRequests: [],
      latestAssistant: [],
    },
    {
      id: 'session-codex',
      provider: 'codex',
      project: 'Fixture',
      lastActivity: '2026-11-28T00:00:00Z',
      status: 'reply saved',
      firstRequest: { topics: ['Other'], references: [] },
      recentRequests: [],
      latestAssistant: [],
    },
  ];
  const input = new PassThrough();
  input.setRawMode = value => { input.isRaw = value; };
  const output = new EventEmitter();
  output.rows = 24;
  output.columns = 100;
  output.write = frame => { output.frame = frame; };
  const result = pickSessions(sessions, input, output);
  const key = (name, value = undefined) => input.emit('keypress', value, { name });
  assert.equal(output.frame.includes('Antigravity · Fixture · progress saved'), true);
  key('/', '/');
  for (const character of 'agy') key(character, character);
  key('return');
  assert.equal(output.frame.includes('Showing rows 1–1 of 1'), true);
  key('return');
  assert.deepEqual((await result).map(row => row.id), ['session-agy']);
});
