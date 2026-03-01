#!/usr/bin/env node
import { readdir, open } from 'fs/promises';
import { join, basename } from 'path';
import { homedir } from 'os';

const VERSION = '1.0.0';
const MAX_CHUNK = 4096;
const TAIL_CHUNK = 8192;

function parseArgs(argv) {
  const args = { days: 0, json: false, utc: false };
  for (const a of argv.slice(2)) {
    if (a.startsWith('--days=')) args.days = parseInt(a.slice(7)) || 0;
    else if (a === '--json') args.json = true;
    else if (a === '--utc') args.utc = true;
    else if (a === '--help' || a === '-h') {
      console.log([
        `cc-session-length v${VERSION}`,
        '',
        'Usage: cc-session-length [options]',
        '',
        'Options:',
        '  --days=N    Only analyze sessions from the last N days',
        '  --utc       Use UTC instead of local time',
        '  --json      Output JSON for piping',
        '  --help      Show this help',
      ].join('\n'));
      process.exit(0);
    }
  }
  return args;
}

async function readChunk(path, fromEnd = false) {
  let fh;
  try {
    fh = await open(path, 'r');
    const buf = Buffer.alloc(fromEnd ? TAIL_CHUNK : MAX_CHUNK);
    let offset = 0;
    if (fromEnd) {
      const stat = await fh.stat();
      offset = Math.max(0, stat.size - TAIL_CHUNK);
    }
    const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch { return ''; }
  finally { await fh?.close(); }
}

function extractFirstTimestamp(text) {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const d = JSON.parse(line);
      if (d.timestamp) return new Date(d.timestamp);
    } catch {}
  }
  return null;
}

function extractLastTimestamp(text) {
  const lines = text.split('\n').reverse();
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const d = JSON.parse(line);
      if (d.timestamp) return new Date(d.timestamp);
    } catch {}
  }
  return null;
}

async function collectSessions(dir, cutoff) {
  const sessions = [];
  let entries;
  try { entries = await readdir(dir); } catch { return sessions; }
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    const path = join(dir, name);
    const head = await readChunk(path, false);
    const firstTs = extractFirstTimestamp(head);
    if (!firstTs) continue;
    if (cutoff && firstTs < cutoff) continue;
    const tail = await readChunk(path, true);
    const lastTs = extractLastTimestamp(tail);
    if (!lastTs) continue;
    const durationMin = (lastTs - firstTs) / 60000;
    if (durationMin < 0) continue;
    sessions.push({ file: name, firstTs, lastTs, durationMin });
  }
  return sessions;
}

const BUCKETS = [
  { label: '< 1 min',   min: 0,   max: 1 },
  { label: '1–5 min',   min: 1,   max: 5 },
  { label: '5–15 min',  min: 5,   max: 15 },
  { label: '15–30 min', min: 15,  max: 30 },
  { label: '30–60 min', min: 30,  max: 60 },
  { label: '1–2 hr',    min: 60,  max: 120 },
  { label: '2–4 hr',    min: 120, max: 240 },
  { label: '4–8 hr',    min: 240, max: 480 },
  { label: '8+ hr',     min: 480, max: Infinity },
];

function median(sorted) {
  if (!sorted.length) return 0;
  const m = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

function mean(arr) {
  return arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0;
}

function classify(medianMin, compactionRate) {
  if (compactionRate >= 0.6) return { label: '⚡ Rapid Cycler', desc: 'Mostly short context-compaction restarts. Your AI works in tight loops.' };
  if (medianMin < 5)  return { label: '🏃 Quick Iterator', desc: 'Short, frequent sessions. Fast feedback cycles.' };
  if (medianMin < 30) return { label: '⚖️  Balanced Worker', desc: 'Mix of short and medium sessions. Steady rhythm.' };
  if (medianMin < 120) return { label: '🔬 Deep Worker',   desc: 'Long, focused sessions. Sustained concentration.' };
  return { label: '🦁 Marathon Coder', desc: 'Multi-hour sessions. Maximum deep work.' };
}

function bar(pct, width = 28) {
  const filled = Math.round(pct / 100 * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function fmtDuration(min) {
  if (min < 1) return `${Math.round(min * 60)}s`;
  if (min < 60) return `${Math.round(min)}m`;
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

async function main() {
  const args = parseArgs(process.argv);
  const claudeDir = join(homedir(), '.claude', 'projects');
  const cutoff = args.days ? new Date(Date.now() - args.days * 86400000) : null;

  let all = [];
  let dirs;
  try { dirs = await readdir(claudeDir); } catch {
    console.error('~/.claude/projects not found');
    process.exit(1);
  }

  for (const d of dirs) {
    const sub = join(claudeDir, d);
    const sessions = await collectSessions(sub, cutoff);
    all.push(...sessions);
  }

  if (!all.length) {
    console.log('No sessions found.');
    process.exit(0);
  }

  const durations = all.map(s => s.durationMin).sort((a, b) => a - b);
  const total = durations.length;
  const avg = mean(durations);
  const med = median(durations);
  const max = durations[total - 1];
  const p90 = durations[Math.floor(total * 0.9)];
  const compactionCount = durations.filter(d => d < 1).length;
  const compactionRate = compactionCount / total;

  const bucketCounts = BUCKETS.map(b => ({
    ...b,
    count: durations.filter(d => d >= b.min && d < b.max).length,
  }));

  const cls = classify(med, compactionRate);

  if (args.json) {
    console.log(JSON.stringify({
      total, avg, median: med, max, p90, compactionRate,
      classification: cls.label,
      buckets: bucketCounts.map(b => ({ label: b.label, count: b.count, pct: b.count / total * 100 })),
    }, null, 2));
    return;
  }

  const tz = args.utc ? 'UTC' : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const scope = args.days ? `Last ${args.days} days` : 'All time';

  const C = {
    reset: '\x1b[0m', bold: '\x1b[1m',
    purple: '\x1b[35m', cyan: '\x1b[36m', yellow: '\x1b[33m',
    orange: '\x1b[38;5;214m', muted: '\x1b[90m',
  };

  const maxBucketCount = Math.max(...bucketCounts.map(b => b.count), 1);

  console.log(`\n${C.purple}${C.bold}cc-session-length${C.reset} — How long are your Claude Code sessions? (${tz})\n`);
  console.log(`${C.muted}${total} sessions · ${scope}${C.reset}\n`);

  for (const b of bucketCounts) {
    const pct = (b.count / total * 100).toFixed(0);
    const barWidth = Math.round(b.count / maxBucketCount * 28);
    const isShort = b.max <= 1;
    const color = isShort ? C.purple : b.max <= 15 ? C.cyan : b.max <= 60 ? C.yellow : C.orange;
    const filled = '█'.repeat(barWidth);
    const empty  = '░'.repeat(28 - barWidth);
    console.log(
      `  ${C.muted}${b.label.padEnd(10)}${C.reset}  ` +
      `${color}${filled}${C.muted}${empty}${C.reset}  ` +
      `${C.muted}${String(b.count).padStart(5)}  (${String(pct).padStart(4)}%)${C.reset}`
    );
  }

  console.log(`\n${'─'.repeat(55)}`);
  console.log(`  ${C.cyan}Session type:${C.reset}     ${C.bold}${cls.label}${C.reset}`);
  console.log(`  ${C.muted}${cls.desc}${C.reset}`);

  console.log(`\n  ${C.muted}Average:${C.reset}  ${C.bold}${fmtDuration(avg)}${C.reset}`);
  console.log(`  ${C.muted}Median:${C.reset}   ${C.bold}${fmtDuration(med)}${C.reset}`);
  console.log(`  ${C.muted}P90:${C.reset}      ${C.bold}${fmtDuration(p90)}${C.reset}`);
  console.log(`  ${C.muted}Longest:${C.reset}  ${C.purple}${C.bold}${fmtDuration(max)}${C.reset}`);
  console.log(`  ${C.muted}< 1 min (compaction):${C.reset}  ${(compactionRate * 100).toFixed(1)}% of all sessions`);

  console.log();
}

main().catch(e => { console.error(e.message); process.exit(1); });
