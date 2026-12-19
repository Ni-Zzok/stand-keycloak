import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const exec = promisify(execFile);
const base = 'http://localhost:8082';
const project = process.env.KEYCLOAK_EXPERIMENT_PROJECT || 'keycloak-bench';
const composeArgs = ['compose', '-p', project, '-f', 'compose.yaml', '-f', 'experiments/compose.yaml'];
const algorithms = ['bench-argon2', 'bench-pbkdf2'];
const timestamp = new Date().toISOString().replaceAll(':', '-');
const output = new URL(`./data/${timestamp}/`, import.meta.url);
const measuredSeconds = 60;
const warmupSeconds = 10;
const idleSeconds = 10;
const maxConcurrent = 256;
const container = node => `${project}-${node}-1`;
await mkdir(output, { recursive: true });

async function save(name, value) {
  await writeFile(new URL(name, output), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
}

async function docker(args) {
  const { stdout, stderr } = await exec('docker', args, { maxBuffer: 8 * 1024 * 1024 });
  return stdout + stderr;
}

async function compose(args) {
  return docker([...composeArgs, ...args]);
}

async function snapshots(nodes, label) {
  const result = {};
  await Promise.all(nodes.map(async node => {
    const response = await fetch(`${base}/experiment-metrics/${node}`, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`${node} metrics HTTP ${response.status}`);
    const text = await response.text();
    const counters = Object.fromEntries(text.split('\n')
      .filter(line => /^(keycloak_credentials_password_hashing_validations_total|keycloak_user_events_total)\{/.test(line))
      .map(line => { const split = line.lastIndexOf(' '); return [line.slice(0, split), Number(line.slice(split + 1))]; }));
    result[node] = counters;
    await save(`${label}-${node}.prom`, text);
  }));
  return result;
}

function parseUnit(value) {
  const match = value.trim().match(/^([\d.]+)\s*(B|KiB|MiB|GiB|TiB)$/);
  if (!match) throw new Error(`Unknown memory unit: ${value}`);
  return Number(match[1]) * { B: 1 / 1048576, KiB: 1 / 1024, MiB: 1, GiB: 1024, TiB: 1048576 }[match[2]];
}

function startStats(nodes) {
  const records = [];
  const errors = [];
  const proc = spawn('docker', ['stats', '--format', '{{json .}}', ...nodes.map(container)], { windowsHide: true });
  let buffer = '';
  proc.stdout.on('data', chunk => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const start = line.indexOf('{'), end = line.lastIndexOf('}');
      if (start < 0 || end < start) continue;
      try {
        const row = JSON.parse(line.slice(start, end + 1));
        const node = nodes.find(name => row.Name === container(name));
        if (!node) continue;
        records.push({ at: new Date().toISOString(), t: performance.now(), node,
          cpuPercent: Number.parseFloat(row.CPUPerc), memoryMiB: parseUnit(row.MemUsage.split('/')[0]), raw: row });
      } catch (error) { errors.push(error.message); }
    }
  });
  proc.stderr.on('data', chunk => errors.push(chunk.toString()));
  proc.on('error', error => errors.push(error.message));
  return { records, errors, stop: () => proc.kill() };
}

async function cgroup(nodes) {
  const result = {};
  await Promise.all(nodes.map(async node => {
    const text = await docker(['exec', container(node), 'bash', '-c', 'cat /sys/fs/cgroup/cpu.stat; cat /sys/fs/cgroup/memory.current']);
    const usage = text.match(/^usage_usec (\d+)/m);
    const memory = text.trim().split('\n').at(-1);
    if (!usage || !/^\d+$/.test(memory.trim())) throw new Error(`Missing cgroup v2 stats for ${node}`);
    result[node] = { timestamp: new Date().toISOString(), t: performance.now(), usageUsec: Number(usage[1]), memoryBytes: Number(memory.trim()) };
  }));
  return result;
}

function cookieUpdate(jar, response) {
  for (const raw of response.headers.getSetCookie()) {
    const first = raw.split(';', 1)[0], separator = first.indexOf('=');
    const name = first.slice(0, separator), value = first.slice(separator + 1);
    if (!value || /max-age=0(?:;|$)/i.test(raw)) jar.delete(name);
    else jar.set(name, value);
  }
}

async function login(realm, i, scheduled, phaseStart) {
  const username = `bench-${String((i % 60) + 1).padStart(3, '0')}`;
  const jar = new Map();
  const started = performance.now();
  const signal = AbortSignal.timeout(25000);
  const steps = {};
  let stage = 'start';
  async function request(name, path, method = 'GET', body) {
    stage = name;
    const url = new URL(path, base);
    if (url.origin !== base) throw new Error('unexpected origin');
    const headers = { 'X-Experiment-Realm': realm };
    if (jar.size) headers.cookie = [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
    if (body !== undefined) {
      headers.origin = base;
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const response = await fetch(url, { method, headers, body, redirect: 'manual', signal });
    steps[name] = response.status;
    cookieUpdate(jar, response);
    return { status: response.status, location: response.headers.get('location'), text: await response.text() };
  }
  const requireStatus = (response, expected) => {
    if (response.status !== expected) throw new Error(`HTTP ${response.status}, expected ${expected}`);
  };
  let success = false, error = null;
  try {
    const begin = await request('login', '/auth/login');
    requireStatus(begin, 302);
    const page = await request('authorize', begin.location);
    requireStatus(page, 200);
    const form = page.text.match(/<form\b[^>]*\bid="kc-form-login"[^>]*\baction="([^"]+)"/i);
    if (!form) throw new Error('password form missing');
    const action = form[1].replaceAll('&amp;', '&');
    const submit = await request('password', action, 'POST', new URLSearchParams({ username, password: 'benchmark-password' }).toString());
    requireStatus(submit, 302);
    const callback = await request('callback', submit.location);
    requireStatus(callback, 302);
    if (callback.location !== '/' || !jar.has('session')) throw new Error('BFF session not established');
    const profile = await request('me', '/api/me');
    requireStatus(profile, 200);
    const user = JSON.parse(profile.text);
    if (user.name !== username || !user.roles.includes('employee')) throw new Error('unexpected BFF profile');
    success = true;
  } catch (problem) {
    error = `${stage}: ${problem.name}: ${problem.message}`;
  }
  const ended = performance.now();
  return { i, username, scheduledMs: scheduled, startedMs: started - phaseStart, endedMs: ended - phaseStart,
    scheduleLagMs: started - phaseStart - scheduled, latencyMs: ended - started, success, error, steps };
}

async function load(realm, rate, seconds) {
  const duration = seconds * 1000;
  const start = performance.now();
  const utc = new Date().toISOString();
  const results = [], pending = new Set();
  for (let i = 0; i < rate * seconds; i++) {
    const scheduled = i * 1000 / rate;
    const wait = start + scheduled - performance.now();
    if (wait > 0) await sleep(wait);
    if (performance.now() >= start + duration || pending.size >= maxConcurrent) {
      results.push({ i, scheduledMs: scheduled, success: false, error: 'generator capacity or scheduling limit', startedMs: null });
      continue;
    }
    const task = login(realm, i, scheduled, start).then(result => results.push(result));
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }
  await sleep(Math.max(0, start + duration - performance.now()));
  const end = start + duration;
  await Promise.all([...pending]);
  results.sort((a, b) => a.i - b.i);
  return { start, end, utc, drainMs: Math.max(0, performance.now() - end), results };
}

const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const percentile = (values, p) => values.length ? [...values].sort((a,b) => a-b)[Math.ceil(values.length*p)-1] : null;

function statsSummary(records, nodes, start, end) {
  return Object.fromEntries(nodes.map(node => {
    const rows = records.filter(row => row.node === node && row.t >= start && row.t < end);
    return [node, { samples: rows.length, meanCpuPercent: mean(rows.map(row => row.cpuPercent)),
      peakMemoryMiB: rows.length ? Math.max(...rows.map(row => row.memoryMiB)) : null }];
  }));
}

function cpuSummary(before, after, nodes) {
  return Object.fromEntries(nodes.map(node => {
    const seconds = (after[node].t - before[node].t) / 1000;
    const cpuSeconds = (after[node].usageUsec - before[node].usageUsec) / 1e6;
    return [node, { seconds, cpuSeconds, meanCores: cpuSeconds / seconds }];
  }));
}

function counterDelta(before, after, nodes, realm) {
  return Object.fromEntries(nodes.map(node => {
    const result = [];
    for (const [key, value] of Object.entries(after[node])) {
      if (!key.includes(`realm="${realm}"`)) continue;
      if (!key.startsWith('keycloak_credentials_password_hashing_validations_total') && !key.includes('event="refresh_token"')) continue;
      const delta = value - (before[node][key] ?? 0);
      if (delta !== 0 || key.startsWith('keycloak_credentials_password_hashing_validations_total')) result.push({ metric: key, delta });
    }
    return [node, result];
  }));
}

async function run(nodes, realm, rate) {
  const label = `${nodes.length}nodes-${realm}-${rate}rps`;
  console.log(`${new Date().toISOString()} ${label}: idle ${idleSeconds}s`);
  const stats = startStats(nodes);
  try {
    await sleep(2200);
    const idleBefore = await cgroup(nodes);
    const idleStart = performance.now();
    await sleep(idleSeconds * 1000);
    const idleEnd = performance.now();
    const idleAfter = await cgroup(nodes);
    console.log(`${new Date().toISOString()} ${label}: warmup ${warmupSeconds}s`);
    const warmup = await load(realm, rate, warmupSeconds);
    await save(`${label}-warmup.json`, warmup);
    const before = await snapshots(nodes, `${label}-before`);
    const cpuBefore = await cgroup(nodes);
    console.log(`${new Date().toISOString()} ${label}: measure ${measuredSeconds}s`);
    const phase = await load(realm, rate, measuredSeconds);
    const cpuAfter = await cgroup(nodes);
    const after = await snapshots(nodes, `${label}-after`);
    const started = phase.results.filter(row => row.startedMs !== null);
    const successful = started.filter(row => row.success);
    const completedInWindow = started.filter(row => row.endedMs <= measuredSeconds * 1000);
    const duration = measuredSeconds;
    const summary = {
      label, realm, nodes, targetRps: rate, duration, scheduled: phase.results.length,
      started: started.length, actualRps: started.length / duration, successful: successful.length,
      completedInWindow: completedInWindow.length,
      successfulInWindow: completedInWindow.filter(row => row.success).length,
      attemptedErrorRate: started.length ? (started.length-successful.length)/started.length : null,
      offeredErrorRate: (phase.results.length-successful.length)/phase.results.length,
      notStarted: phase.results.length-started.length, drainMs: phase.drainMs,
      p50Ms: percentile(successful.map(row => row.latencyMs),0.50),
      p95Ms: percentile(successful.map(row => row.latencyMs),0.95),
      p95ScheduleLagMs: percentile(started.map(row => row.scheduleLagMs),0.95),
      errors: Object.fromEntries([...new Set(phase.results.filter(row=>!row.success).map(row=>row.error))]
        .map(error=>[error,phase.results.filter(row=>row.error===error).length])),
      metrics: counterDelta(before, after, nodes, realm),
      idle: statsSummary(stats.records, nodes, idleStart, idleEnd),
      measured: statsSummary(stats.records, nodes, phase.start, phase.end),
      idleCgroup: cpuSummary(idleBefore,idleAfter,nodes),
      measuredCgroup: cpuSummary(cpuBefore,cpuAfter,nodes),
      boundaries: { idleBefore,idleAfter,cpuBefore,cpuAfter, idleStart, idleEnd, measureStart: phase.start, measureEnd: phase.end },
    };
    await save(`${label}-attempts.json`, phase);
    await save(`${label}-docker-stats.json`, { records: stats.records, errors: stats.errors });
    await save(`${label}-summary.json`, summary);
    console.log(JSON.stringify({ label, started: summary.started, success: summary.successful, p50Ms: summary.p50Ms, p95Ms: summary.p95Ms, metrics: summary.metrics, measured: summary.measured }));
    return summary;
  } finally { stats.stop(); }
}

async function waitDown() {
  const deadline = Date.now()+60000;
  while (Date.now()<deadline) {
    const log = await compose(['logs','--timestamps','--tail','100','keycloak-proxy']);
    const lines = log.split('\n').filter(line => /keycloak1 is DOWN|keycloak1 was DOWN/.test(line));
    if (lines.length && /1 active|maintenance/.test(lines.at(-1))) {
      await save('failover.log', log);
      return;
    }
    await sleep(1000);
  }
  throw new Error('HAProxy did not report keycloak1 DOWN');
}

const summaries = [];
try {
  await save('environment.txt', await docker(['info','--format','{{.NCPU}} logical CPUs; {{.MemTotal}} bytes RAM; {{.ServerVersion}}']) + await compose(['ps']));
  for (const realm of algorithms) {
    const smoke = await login(realm,0,0,performance.now());
    await save(`${realm}-smoke.json`,smoke);
    if (!smoke.success) throw new Error(`${realm} smoke login failed: ${smoke.error}`);
  }
  for (const nodes of [['keycloak1','keycloak2'], ['keycloak2']]) {
    if (nodes.length === 1) {
      console.log(await compose(['stop','keycloak1']));
      await waitDown();
      console.log('HAProxy excluded keycloak1');
    }
    for (const rate of [5,30]) {
      for (const realm of algorithms) {
        summaries.push(await run(nodes, realm, rate));
        await save('summary.json',summaries);
      }
    }
  }
} finally {
  await save('summary.json',summaries);
  await save('haproxy.log',await compose(['logs','--timestamps','keycloak-proxy']));
  console.log(await compose(['start','--wait','--wait-timeout','240','keycloak1']));
  await save('final-bench-ps.txt',await compose(['ps']));
}
