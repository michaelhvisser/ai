// Transcript text is private. This table emits only fixed labels and typed work-item IDs.
const topics = [
  ['GitHub issues and pull requests', /\bpr\s*(?:#?\d|details|review)|pull requests?|review comments?|code review|\bgithub\b/gi],
  ['CI and test validation', /check-fast|\bci\b|gate receipt|regression tests?|unit tests?|integration tests?|validator|test suite/gi],
  ['Deployments and releases', /deploy|production|staging|preview env|rollback|release/gi],
  ['Database migrations and queries', /migrat(?:e|ion|ing)|backfill|repair scripts?|query plan|\bexplain analyze\b|sql performance|slow quer|database indexing|postgres|sqlite/gi],
  ['API contracts and schemas', /openapi|api contract|response schema|graphql|rest api|protobuf|sqlc|pgx/gi],
  ['Frontend and UI', /frontend|ui review|design system|screenshots?|next\.js|react|tailwind|shadcn|astro|css/gi],
  ['Mobile app development', /\bios\b|swift|android|kotlin|react native|expo|mobile app/gi],
  ['Authentication and permissions', /permissions?|authorization|oauth|rbac|tenant isolation|access controls?|authentica/gi],
  ['Credentials and secret rotation', /credential|secret manager|rotate.*secret|revok.*(?:token|key)|\.envrc/gi],
  ['Local development services', /local services|docker|compose|localhost|dev server|shared services|worktree setup|port conflict/gi],
  ['Background jobs and workflows', /\btemporal\b|workflow fail|sync fail|sync[- ]run|queue|worker|reconcil/gi],
  ['Billing and subscriptions', /billing|subscriptions?|stripe|pricing|invoice|seat limits?/gi],
  ['Analytics and reporting', /analytics|engagement|dashboards?|reporting|metrics?|cohorts?|scorecard/gi],
  ['Email and notifications', /email|sendgrid|resend|postmark|\bses\b|notifications?/gi],
  ['Skills, plugins, and agent config', /\bskills?\b|plugin|agents\.md|claude\.md|system prompt|agent config|skill discovery/gi],
  ['Terminal chat recovery', /ghostty|chat crash|resume (?:the )?(?:chat|session)|restart (?:the )?(?:chat|session)|chat id|terminal session|wrap[- ]up/gi],
  ['Automations and scheduling', /automation|cron|scheduled (?:run|task)|scheduler|\bloop\b/gi],
  ['Browser and accessibility', /browser|playwright|devtools|accessibility|keyboard navigation|focus management|contrast/gi],
  ['Observability and error reporting', /datadog|sentry|posthog|telemetry|observability|incident|trace id|error report/gi],
  ['Performance and profiling', /high cpu|\bcpu\b|memory leak|out of memory|\boom\b|profili|benchmark|latency/gi],
  ['Documentation and decisions', /documentation|\brunbook|\badr\b|\bcontext\.md\b|public docs|decision record/gi],
  ['Branch and worktree cleanup', /worktree|cherry.pick|rebase|merge conflicts?|cleanup|stale branch|dirty branch/gi],
  ['Planning, triage, and dependencies', /triage|priority|next steps?|dependencies|what.s left|status review|plan work|effort/gi],
  ['Media and video processing', /video production|remotion|ffmpeg|storyboard|captions?|voiceover/gi],
];

const signals = [
  ['request to implement or fix', /\b(?:can you |please |let.s |go ahead and )?(?:implement|fix|ship|change|create|add|remove|repair|resolve|build|rework)\b/i],
  ['request to review or diagnose', /\b(?:review|investigate|inspect|look into|check|diagnos|audit|verify|research)\w*\b/i],
  ['request to monitor or wait', /\b(?:wait|monitor|watch|babysit|poll)\b/i],
  ['approval or decision pending', /\b(?:needs? (?:your |human )?approval|awaiting approval|pending approval|waiting (?:on|for) (?:approval|your)|need your (?:approval|decision)|once you (?:confirm|approve)|please (?:approve|confirm|choose))\b/i],
  ['reported blockers or failures', /\b(?:blocked (?:on|by)|blocker|failed|failing|could not|unable to|timed out|timeout|crash(?:ed|es)?|rejected)\b/i],
  ['reported passing tests or checks', /\b(?:all (?:checks|tests) pass(?:ed|ing)?|(?:tests?|checks?|validation|checks? ran) (?:passed|is green|are green)|go test[^\n]*\bpass(?:ed)?\b|check-fast passed)\b/i],
  ['reported a commit, push, or merge', /\b(?:committed|pushed|merged|opened (?:a |the )?(?:pr|pull request))\b/i],
  ['reported a deployment', /\b(?:deployed|deployment (?:passed|complete|succeeded))\b/i],
  ['work remains or was in progress', /\b(?:still (?:needs?|waiting|running|open|working)|remaining work|in progress|next step|left off|continues?|working on)\b/i],
];

const wrapUpClosed = /^\s*(?:[*_`]*\s*)?WRAP_UP_STATUS:\s*CLOSED\b/im;
const wrapUpOpen = /^\s*(?:[*_`]*\s*)?WRAP_UP_STATUS:\s*OPEN\b/im;
const closingQuestion = /\b(?:(?:can|may|should)\s+(?:i|we|you)\s+(?:safely\s+)?close|(?:(?:am\s+i|are\s+we|we(?:'re| are)?)\s+)?good\s+to\s+close)\s+(?:(?:out|down)\s+)?(?:(?:this|the)\s+)?(?:chat|thread|session|conversation)\b/i;
const explicitClose = /(?:^|[.!?\n]\s*|\*\*)(?:yes[, .!—–-]+\s*(?:(?:you(?:'re|\s+are)?\s+)?(?:can|good\s+to|all\s+good\s+to|all\s+set\s+to|safe\s+to)\s+|(?:it(?:'s|\s+is)\s+)?safe\s+to\s+)|(?:you\s+can|you(?:'re|\s+are)\s+(?:all\s+)?(?:good|set)\s+to|all\s+good\s+to)\s+(?:safely\s+)?|(?:it(?:'s|\s+is)\s+)?safe\s+to\s+)(?:close|archive)\s+(?:(?:out|down)\s+)?(?:(?:this|the)\s+)?(?:chat|thread|session|conversation)\b/i;
const declineClose = /\b(?:do not|don.t|cannot|can.t|shouldn.t|not safe to|not good to|too early to)\s+close\b|\bnot (?:yet|ready)\b/i;

export function closeSignal(body, role, question = false) {
  const clean = body.replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*|^\s*>[^\n]*/gm, '').trim();
  if (role === 'user') return closingQuestion.test(clean);
  if (wrapUpOpen.test(clean)) return false;
  if (wrapUpClosed.test(clean)) return true;
  if (declineClose.test(clean)) return false;
  if (explicitClose.test(clean)) return true;
  if (question && /^(?:[*_# ]*)yes(?:[.!,:*—–\s-]|$)/i.test(clean)) return true;
  const line = clean.split('\n').filter(Boolean).at(-1) ?? '';
  const match = closingQuestion.exec(line);
  return Boolean(match && /^[?!.\s*]*$/.test(line.slice(match.index + match[0].length)));
}

export function evidence(body) {
  const matches = [];
  for (const [label, pattern] of topics) {
    const result = [...body.matchAll(pattern)];
    if (result.length) matches.push({ label, score: Math.min(result.length, 3), first: result[0].index });
  }
  matches.sort((a, b) => b.score - a.score || a.first - b.first);
  const references = new Set();
  for (const match of body.matchAll(/(?<![A-Za-z0-9_-])([A-Z]{2,5})-([1-9]\d{0,5})(?![A-Za-z0-9_-])/g)) {
    references.add(match[1] + '-' + match[2]);
  }
  for (const match of body.matchAll(/\b(?:PR|pull request|GitHub issue)\s*#([1-9]\d{0,5})\b/gi)) {
    references.add((/^github/i.test(match[0]) ? 'Issue #' : 'PR #') + match[1]);
  }
  for (const match of body.matchAll(/https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/(pull|issues)\/([1-9]\d{0,5})\b/gi)) {
    references.add((match[1].toLowerCase() === 'pull' ? 'PR #' : 'Issue #') + match[2]);
  }
  return {
    topics: matches.slice(0, 5).map(match => match.label),
    references: [...references].slice(0, 8),
    signals: signals.filter(([, pattern]) => pattern.test(body)).map(([label]) => label),
  };
}
