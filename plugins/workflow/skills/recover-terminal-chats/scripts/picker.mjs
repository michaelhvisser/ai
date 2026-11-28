import { emitKeypressEvents } from 'node:readline';

const providerNames = { codex: 'Codex', claude: 'Claude Code', agy: 'Antigravity' };

function describe(session) {
  const evidence = [
    session.recentRequests.at(-1), session.firstRequest, session.latestAssistant.at(-1),
  ].filter(Boolean);
  const topics = [...new Set(evidence.flatMap(item => item.topics))].slice(0, 3);
  const references = [...new Set(evidence.flatMap(item => item.references))].slice(0, 3);
  return [...topics, ...references].join(' / ') || 'No task details recovered';
}

export async function pickSessions(sessions, input = process.stdin, output = process.stdout) {
  const ordered = [...sessions].sort((a, b) => Number(a.status === 'reply saved') - Number(b.status === 'reply saved'));
  const rows = ordered.map(session => ({
    ...session,
    providerName: providerNames[session.provider],
    summary: describe(session),
  }));
  const selected = new Set();
  const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });
  let shown = rows;
  let cursor = 0;
  let start = 0;
  let query = '';
  let editing = false;
  let previousQuery = '';
  const wasRaw = Boolean(input.isRaw);
  const wasFlowing = input.readableFlowing === true;

  const fit = line => {
    const width = (output.columns || 100) - 1;
    return line.length > width ? line.slice(0, width - 1) + '…' : line;
  };
  const pageSize = () => Math.max(1, Math.floor(((output.rows || 24) - 8) / 3));

  function draw() {
    const size = pageSize();
    if (cursor < start) start = cursor;
    if (cursor >= start + size) start = cursor - size + 1;
    const title = editing ? 'Filter (Enter to apply, Esc to cancel)' : 'Filter (/ to edit)';
    const lines = [
      'Recover terminal chats',
      rows.length + ' chats without a formal close | ' + selected.size + ' selected',
      '↑/↓ move  Space mark  a mark all  Enter open  / filter  Esc quit',
      'PgUp/PgDn or b/f page  g/G first/last',
      title + ': ' + query,
      '',
    ];
    for (let index = start; index < Math.min(start + size, shown.length); index++) {
      const row = shown[index];
      const mark = (index === cursor ? '> ' : '  ') + (selected.has(row) ? '[x] ' : '[ ] ');
      const status = row.closingQuestionPending ? 'closing question pending' : row.status;
      lines.push(
        mark + row.providerName + ' · ' + row.project + ' · ' + status,
        '      ' + row.summary,
        '      ' + row.id + ' · ' + time.format(new Date(row.lastActivity)),
      );
    }
    if (!shown.length) lines.push('No matching chats.');
    else lines.push('', 'Showing rows ' + (start + 1) + '–' + Math.min(start + size, shown.length) + ' of ' + shown.length);
    output.write('\x1b[H\x1b[2J' + lines.map(fit).join('\r\n'));
  }

  function movePage(direction) {
    const size = pageSize();
    const offset = direction * size;
    start = Math.min(Math.max(0, shown.length - size), Math.max(0, start + offset));
    cursor = Math.min(Math.max(0, shown.length - 1), Math.max(0, cursor + offset));
  }

  function filter() {
    const terms = query.trim().toLowerCase().split(/\s+/);
    shown = rows.filter(row => {
      const description = [row.provider, row.providerName, row.project, row.status, row.id, row.summary].join(' ').toLowerCase();
      return terms.every(term => description.includes(term));
    });
    cursor = 0;
    start = 0;
  }

  return new Promise(resolve => {
    function finish(result) {
      input.off('keypress', onKey);
      input.off('end', onEnd);
      output.off('resize', draw);
      input.setRawMode(wasRaw);
      if (!wasFlowing) input.pause();
      output.write('\x1b[?25h\x1b[?1049l');
      resolve(result);
    }

    function onEnd() {
      finish([]);
    }

    function onKey(value, key = {}) {
      if (key.ctrl && (key.name === 'c' || key.name === 'd')) return finish([]);
      if (editing) {
        if (key.name === 'return' || key.name === 'enter') {
          editing = false;
        } else if (key.name === 'escape') {
          query = previousQuery;
          editing = false;
          filter();
        } else if (key.name === 'backspace') {
          query = query.slice(0, -1);
          filter();
        } else if (!key.ctrl && !key.meta && value && /^[^\p{C}]+$/u.test(value)) {
          query += value;
          filter();
        }
      } else if (key.name === 'escape' || value === 'q') {
        return finish([]);
      } else if (key.name === 'return' || key.name === 'enter') {
        if (selected.size) return finish(rows.filter(row => selected.has(row)));
        if (shown[cursor]) return finish([shown[cursor]]);
      } else if (key.name === 'pageup' || value === 'b') {
        movePage(-1);
      } else if (key.name === 'pagedown' || value === 'f') {
        movePage(1);
      } else if (key.name === 'up') {
        cursor = Math.max(0, cursor - 1);
      } else if (key.name === 'down') {
        cursor = Math.max(0, Math.min(shown.length - 1, cursor + 1));
      } else if (key.name === 'home' || value === 'g') {
        cursor = 0;
      } else if (key.name === 'end' || value === 'G') {
        cursor = Math.max(0, shown.length - 1);
      } else if (value === 'a' || (key.ctrl && key.name === 'a')) {
        const allMarked = shown.every(row => selected.has(row));
        for (const row of shown) {
          if (allMarked) selected.delete(row);
          else selected.add(row);
        }
      } else if (key.name === 'space' && shown[cursor]) {
        const row = shown[cursor];
        if (selected.has(row)) selected.delete(row);
        else selected.add(row);
      } else if (value === '/') {
        previousQuery = query;
        editing = true;
      }
      draw();
    }

    emitKeypressEvents(input);
    input.setRawMode(true);
    input.on('keypress', onKey);
    input.once('end', onEnd);
    output.on('resize', draw);
    input.resume();
    output.write('\x1b[?1049h\x1b[?25l');
    draw();
  });
}
