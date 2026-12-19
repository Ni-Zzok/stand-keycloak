import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

if (!process.argv[2]) throw new Error('Usage: node experiments/summarize.mjs <run-directory>');
const folder = resolve(process.argv[2]);
const runs = JSON.parse(await readFile(join(folder,'summary.json'),'utf8'));
const numbers = value => value == null ? '—' : Number(value).toFixed(2);
const pct = value => value == null ? '—' : numbers(value*100);

async function metricValues(run, node, stage) {
  const content = await readFile(join(folder,`${run.label}-${stage}-${node}.prom`),'utf8');
  return Object.fromEntries(content.split('\n')
    .filter(line => /^(keycloak_credentials_password_hashing_validations_total|keycloak_user_events_total)\{/.test(line))
    .map(line => { const split = line.lastIndexOf(' '); return [line.slice(0,split),Number(line.slice(split+1))]; }));
}

const rows = [];
const replicaRows = [];
for (const run of runs) {
  const replica = {};
  let cpuSecondsExtra = 0;
  for (const node of run.nodes) {
    const before = await metricValues(run,node,'before');
    const after = await metricValues(run,node,'after');
    const delta = pattern => Object.entries(after).filter(([key]) => key.includes(`realm="${run.realm}"`) && pattern.test(key))
      .reduce((sum,[key,value])=>sum+value-(before[key]??0),0);
    const metrics = run.metrics[node];
    const valid = delta(/^keycloak_credentials_password_hashing_validations_total.*outcome="valid"/);
    const total = delta(/^keycloak_credentials_password_hashing_validations_total/);
    const code = delta(/^keycloak_user_events_total\{error="",event="code_to_token"/);
    const refresh = delta(/^keycloak_user_events_total.*event="refresh_token"/);
    const measured = run.measured[node], idle = run.idle[node];
    const measuredCpu = run.measuredCgroup[node], idleCpu = run.idleCgroup[node];
    cpuSecondsExtra += measuredCpu.cpuSeconds - idleCpu.meanCores*measuredCpu.seconds;
    replica[node] = { valid,total,code,refresh,measured,idle,measuredCpu,idleCpu,
      strength: metrics.map(item=>item.metric.match(/hashing_strength="([^"]+)"/)?.[1]).filter(Boolean).join(' / ') };
    replicaRows.push({ run:run.label,node,...replica[node] });
  }
  rows.push({ run, replica, cpuSecondsExtra, cpuMsPerSuccess: run.successful ? cpuSecondsExtra*1000/run.successful : null });
}

const text = ['# Сводка нагрузочного эксперимента','',
  '## Входы и задержки','',
  '| Реплик | Алгоритм | Задано, входов/с | Факт, попыток/с | Начато | Успешно | Ошибки начатых, % | Не выполнено от задания, % | p50, мс | p95, мс | Успехов в 60 с | Успехов/с в 60 с | Проверок пароля | Обменов кода | Refresh | CPU мс/успех сверх простоя |',
  '|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
const sum = (replica,key) => Object.values(replica).reduce((a,r)=>a+r[key],0);
for (const {run,replica,cpuMsPerSuccess} of rows) {
  text.push(`| ${run.nodes.length} | ${run.realm.replace('bench-','')} | ${run.targetRps} | ${numbers(run.actualRps)} | ${run.started} | ${run.successful} | ${pct(run.attemptedErrorRate)} | ${pct(run.offeredErrorRate)} | ${numbers(run.p50Ms)} | ${numbers(run.p95Ms)} | ${run.successfulInWindow} | ${numbers(run.successfulInWindow/run.duration)} | ${sum(replica,'total')} | ${sum(replica,'code')} | ${sum(replica,'refresh')} | ${numbers(cpuMsPerSuccess)} |`);
}
text.push('', '## Ресурсы и счётчики каждой реплики','',
  '| Прогон | Реплика | CPU простой, vCPU (cgroup) | CPU нагрузка, vCPU (cgroup) | CPU нагрузка, % (docker stats) | Пик памяти простой, МиБ | Пик памяти нагрузка, МиБ | Сэмплов нагрузки | Проверок (valid/все) | Обменов кода | Метка hashing_strength |',
  '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
for (const r of replicaRows) {
  text.push(`| ${r.run} | ${r.node} | ${numbers(r.idleCpu.meanCores)} | ${numbers(r.measuredCpu.meanCores)} | ${numbers(r.measured.meanCpuPercent)} | ${numbers(r.idle.peakMemoryMiB)} | ${numbers(r.measured.peakMemoryMiB)} | ${r.measured.samples} | ${r.valid}/${r.total} | ${r.code} | ${r.strength} |`);
}
text.push('', '## Ошибки и ограничения генератора','');
for (const {run} of rows) {
  text.push(`- ${run.label}: не запущено ${run.notStarted}; p95 отставания генератора ${numbers(run.p95ScheduleLagMs)} мс; дренирование ${numbers(run.drainMs)} мс; ошибки ${JSON.stringify(run.errors)}.`);
}
await writeFile(join(folder,'SUMMARY.md'),text.join('\n')+'\n');

const csv = [['replicas','algorithm','target_rps','actual_rps','scheduled','started','successful','successful_in_window','successful_rps_in_window','attempted_errors_percent','offered_not_successful_percent','p50_ms','p95_ms','validations_kc1','validations_kc2','code_to_token','refresh_token',
  'cpu_kc1_idle_cores','cpu_kc1_load_cores','mem_kc1_idle_MiB','mem_kc1_peak_MiB','cpu_kc2_idle_cores','cpu_kc2_load_cores','mem_kc2_idle_MiB','mem_kc2_peak_MiB','cpu_ms_per_success_above_idle']];
for (const {run,replica,cpuMsPerSuccess} of rows) {
  const fields = [run.nodes.length,run.realm,run.targetRps,run.actualRps,run.scheduled,run.started,run.successful,run.successfulInWindow,run.successfulInWindow/run.duration,run.attemptedErrorRate*100,run.offeredErrorRate*100,run.p50Ms,run.p95Ms,replica.keycloak1?.total,replica.keycloak2?.total,sum(replica,'code'),sum(replica,'refresh')];
  for (const node of ['keycloak1','keycloak2']) {
    const r = replica[node];
    fields.push(r?.idleCpu.meanCores,r?.measuredCpu.meanCores,r?.idle.peakMemoryMiB,r?.measured.peakMemoryMiB);
  }
  fields.push(cpuMsPerSuccess);
  csv.push(fields);
}
await writeFile(join(folder,'summary.csv'),csv.map(row=>row.map(value=>value??'').join(',')).join('\n')+'\n');
console.log(`Summarized ${runs.length} runs in ${folder}`);
