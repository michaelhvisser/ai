import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function shellArg(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function startupCommand(argv) {
  // Ghostty's AppleScript surface treats this string as the shell command body.
  return argv.map(shellArg).join(' ');
}

export function ghosttyOpen(cwd, argv, mode = 'restore') {
  const command = startupCommand(argv);
  const call = spawnSync('/usr/bin/osascript', [
    fileURLToPath(new URL('./restore.applescript', import.meta.url)), cwd, command, mode,
  ], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  const reply = call.stdout?.trim();
  if (call.status === 0) {
    if (reply === 'opened tab') return { status: 'tab opened' };
    if (reply === 'opened first tab in new window') return { status: 'tab opened in a new window' };
    if (reply === 'no existing window') {
      return { status: 'Ghostty tab unavailable', reason: 'No Ghostty window is open for the tab test.' };
    }
  }

  const diagnostic = call.stderr ?? '';
  let reason = 'Ghostty did not confirm the tab.';
  if (/\(-1743\)/.test(diagnostic)) reason = 'macOS Automation permission denied.';
  else if (/\(-10827\)/.test(diagnostic)) reason = 'macOS Launch Services could not run Ghostty (-10827).';
  else if (call.error?.code === 'ETIMEDOUT') reason = 'Ghostty did not respond before the timeout.';
  else if (call.error?.code === 'ENOENT') reason = 'macOS osascript is unavailable.';
  return { status: 'Ghostty launch unverified', reason };
}

