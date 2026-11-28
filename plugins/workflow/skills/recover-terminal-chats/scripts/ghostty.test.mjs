import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startupCommand } from './ghostty.mjs';

test('Ghostty can execute the AppleScript surface command with exact arguments', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ghostty-command-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const marker = "a space, apostrophe's, and $(literal)";
  const command = startupCommand(['/usr/bin/touch', marker]);

  // Exercise Ghostty's Darwin shell wrapper and its plain /bin/sh fallback.
  const darwin = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', 'exec -l ' + command], { cwd });
  assert.equal(darwin.status, 0);
  assert.ok(existsSync(join(cwd, marker)));
  rmSync(join(cwd, marker));

  const fallback = spawnSync('/bin/sh', ['-c', command], { cwd });
  assert.equal(fallback.status, 0);
  assert.ok(existsSync(join(cwd, marker)));
});
