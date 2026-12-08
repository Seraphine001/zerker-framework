import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLOSED = new Set(['已完成', '已取消', '已暂停']);
const STATES = new Set(['待推进', '进行中', '待确认', '卡住', '待触发', ...CLOSED]);
const PRECISIONS = new Set(['day', 'month', 'range', 'none']);
const DATE_FIELDS = ['planned_date', 'due_date', 'reminder_date', 'window_start', 'window_end'];
const EDITABLE = new Set(['title', 'project', 'owner', 'status', 'progress', 'next_action',
  'completion_evidence', 'planned_date', 'due_date', 'reminder_date', 'window_start', 'window_end',
  'target_month', 'date_precision', 'date_certainty', 'parent_id', 'notes', 'acceptance', 'sources']);

export function todayShanghai() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  return ['year', 'month', 'day'].map(k => parts.find(p => p.type === k).value).join('-');
}

function isDay(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s ?? '')) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.valueOf()) && d.toISOString().slice(0, 10) === s;
}
function daysBetween(a, b) {
  return Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
}

export function validateRegistry(data) {
  if (data.schema_version !== 1 || !Number.isInteger(data.revision) || !Array.isArray(data.tasks)) {
    throw new Error('台账格式或版本无效');
  }
  const ids = new Set();
  for (const t of data.tasks) {
    if (!t.id || ids.has(t.id) || !t.title || !t.project || !t.owner) throw new Error('事务ID重复或必填项缺失');
    ids.add(t.id);
    if (!STATES.has(t.status) || !PRECISIONS.has(t.date_precision)) throw new Error(`状态或日期精度无效：${t.id}`);
    if (!['已确认', '暂定', '建议待采纳', '待定'].includes(t.date_certainty)) throw new Error(`日期确认程度无效：${t.id}`);
    for (const k of DATE_FIELDS) if (t[k] && !isDay(t[k])) throw new Error(`无效日期：${t.id}/${k}`);
    if (t.target_month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(t.target_month)) throw new Error(`无效月份：${t.id}`);
    if (t.date_precision === 'month' && (!t.target_month || DATE_FIELDS.some(k => t[k]))) {
      throw new Error(`月份事项不得伪造具体日：${t.id}`);
    }
    if (t.date_precision === 'none' && (t.target_month || DATE_FIELDS.some(k => t[k]))) {
      throw new Error(`无日期事项含排期：${t.id}`);
    }
    if (t.window_start && t.window_end && t.window_start > t.window_end) throw new Error(`区间倒置：${t.id}`);
    if (t.status === '已完成' && !t.completion_evidence) throw new Error(`完成依据缺失：${t.id}`);
    if (!Array.isArray(t.history) || !Array.isArray(t.sources) || t.sources.some(s => typeof s !== 'string' || !s.trim())) {
      throw new Error(`来源或历史格式无效：${t.id}`);
    }
  }
  for (const t of data.tasks) {
    if (t.parent_id && !ids.has(t.parent_id)) throw new Error(`父事务不存在：${t.id}`);
    const seen = new Set([t.id]);
    let p = t.parent_id;
    while (p) {
      if (seen.has(p)) throw new Error(`父子循环：${t.id}`);
      seen.add(p); p = data.tasks.find(x => x.id === p)?.parent_id;
    }
  }
  return data;
}

export function tasksForDate(data, day) {
  validateRegistry(data);
  if (!isDay(day)) throw new Error('汇报日期应为 YYYY-MM-DD');
  const out = { date: day, timezone: 'Asia/Shanghai', today: [], upcoming: [],
    follow_up: [], in_progress: [], this_month: [], undated: [], suggestions: [], triggers: [],
    recent_progress: [], parent_context: [] };
  for (const t of data.tasks) {
    const dates = [t.planned_date, t.due_date, t.reminder_date, t.window_end].filter(Boolean);
    const future = dates.filter(x => x >= day).sort();
    // 常规早报个人财务仅展示未来三天内明确到期事项，不展示余额或旧逾期猜测。
    if (t.project === '个人财务' && (t.kind === 'goal' || !t.due_date || daysBetween(day, t.due_date) < 0 || daysBetween(day, t.due_date) > 3)) continue;
    if (t.history.some(h => h.kind === 'user_update' && isDay(h.on) && daysBetween(h.on, day) >= 0 && daysBetween(h.on, day) <= 1)) {
      out.recent_progress.push(t);
    }
    if (CLOSED.has(t.status)) continue;
    let parent = t.parent_id, suppressed = false;
    while (parent) {
      const p = data.tasks.find(x => x.id === parent);
      if (CLOSED.has(p.status)) { suppressed = true; break; }
      parent = p.parent_id;
    }
    if (suppressed) continue;
    if (t.date_certainty === '建议待采纳') { out.suggestions.push(t); continue; }
    if (t.status === '待触发' || t.kind === 'trigger') { out.triggers.push(t); continue; }
    if (t.date_precision === 'month') {
      if (t.target_month === day.slice(0, 7)) out.this_month.push(t);
      else if (t.target_month < day.slice(0, 7)) out.follow_up.push(t);
      continue;
    }
    if (dates.includes(day) || (t.window_start && t.window_end && day >= t.window_start && day <= t.window_end)) out.today.push(t);
    else if (future.length && daysBetween(day, future[0]) <= 3) out.upcoming.push(t);
    else if (dates.some(x => x < day)) out.follow_up.push(t);
    else if (t.status === '进行中') out.in_progress.push(t);
    else if (!dates.length) out.undated.push(t);
  }
  const groups = ['today', 'upcoming', 'follow_up', 'in_progress'];
  const parents = new Set(groups.flatMap(k => out[k]).map(t => t.parent_id).filter(Boolean));
  for (const k of groups) {
    for (const t of out[k]) if (parents.has(t.id)) {
      out.parent_context.push({ id: t.id, title: t.title, due_date: t.due_date, status: t.status });
    }
    out[k] = out[k].filter(t => !parents.has(t.id));
  }
  return out;
}

export function applyMutation(data, operation) {
  validateRegistry(data);
  if (operation.expected_revision !== data.revision) throw new Error('版本已变，请先重新读取，禁止覆盖进度');
  if (!isDay(operation.on) || !operation.source?.trim()) throw new Error('必须给出反馈日期与来源');
  const next = structuredClone(data);
  if (operation.action === 'add') {
    if (next.tasks.some(t => t.id === operation.task?.id)) throw new Error('事务已存在，应更新同一ID');
    const t = structuredClone(operation.task);
    t.created_date = operation.on; t.updated_date = operation.on;
    t.history = [{ on: operation.on, kind: 'user_update', source: operation.source, changes: { created: true } }];
    next.tasks.push(t);
  } else if (operation.action === 'update') {
    const t = next.tasks.find(t => t.id === operation.id);
    if (!t) throw new Error('事务不存在');
    const changes = {};
    const fields = Object.entries(operation.patch ?? {});
    const sourceOnly = fields.length === 1 && fields[0][0] === 'sources';
    for (const [k, v] of fields) {
      if (!EDITABLE.has(k)) throw new Error(`不允许修改字段：${k}`);
      if (JSON.stringify(t[k]) !== JSON.stringify(v)) { changes[k] = { before: t[k] ?? null, after: v }; t[k] = v; }
    }
    if (t.status === '已完成' && !t.completion_evidence) t.completion_evidence = operation.source;
    t.updated_date = operation.on;
    t.history.push({ on: operation.on, kind: sourceOnly ? 'source_refresh' : 'user_update',
      source: operation.source, changes });
  } else throw new Error('只支持 add 或 update');
  next.revision += 1; next.updated_date = operation.on;
  validateRegistry(next);
  return next;
}

function cell(s) { return String(s ?? '—').replaceAll('|', '／').replaceAll('\n', ' '); }
function when(t) {
  if (t.target_month) return `${t.target_month}（仅月份）`;
  return [t.planned_date ? `执行 ${t.planned_date}` : '', t.due_date ? `截止 ${t.due_date}` : '',
    t.reminder_date ? `提醒 ${t.reminder_date}` : '',
    t.window_start ? `区间 ${t.window_start} 至 ${t.window_end ?? '待定'}` : ''].filter(Boolean).join('；') || '日期待定';
}
export function renderRegistryMarkdown(data) {
  validateRegistry(data);
  const head = '# 小泽统一事务总览\n\n由事务台账.json生成，修改进度请更新同一事务ID并保留历史。此页不是新排期。\n\n';
  let s = head + `台账版本 ${data.revision}；更新 ${data.updated_date}；日期按北京时间。\n\n`;
  for (const [title, items] of [['当前事务', data.tasks.filter(t => !CLOSED.has(t.status))], ['已收口记录', data.tasks.filter(t => CLOSED.has(t.status))]]) {
    s += `## ${title}\n\n| ID | 项目 | 事务 | 日期与确认程度 | 状态与进度 | 下一步 |\n|---|---|---|---|---|---|\n`;
    s += items.map(t => `| ${cell(t.id)} | ${cell(t.project)} | ${cell(t.title)} | ${cell(when(t))}；${cell(t.date_certainty)} | ${cell(t.status)}；${cell(t.progress)} | ${cell(t.next_action)} |`).join('\n') + '\n\n';
  }
  return s;
}

function cli() {
  const args = process.argv.slice(2), cmd = args.shift();
  function option(name, fallback) { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1]; }
  const file = path.resolve(option('--file', path.join(HERE, '事务台账.json')));
  const read = () => validateRegistry(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
  if (cmd === 'validate') { const d = read(); console.log(`有效：revision=${d.revision}，${d.tasks.length}条事务`); }
  else if (cmd === 'briefing') console.log(JSON.stringify(tasksForDate(read(), option('--date', todayShanghai())), null, 2));
  else if (cmd === 'render') {
    const out = path.resolve(option('--out', path.join(path.dirname(file), '事务总览.md')));
    fs.writeFileSync(out, renderRegistryMarkdown(read()), 'utf8'); console.log(out);
  } else if (cmd === 'apply') {
    const opFile = option('--operation'); if (!opFile) throw new Error('需要 --operation 操作JSON文件');
    const lock = `${file}.lock`, temp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(lock, 'wx');
    try {
      const next = applyMutation(read(), JSON.parse(fs.readFileSync(opFile, 'utf8').replace(/^\uFEFF/, '')));
      fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', 'utf8');
      fs.renameSync(temp, file);
      console.log(`已更新 revision=${next.revision}；请 render 并同步项目记录、总览和完整包`);
    } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }); fs.rmSync(temp, { force: true }); }
  } else throw new Error('命令：validate | briefing --date YYYY-MM-DD | render | apply --operation 操作.json');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { cli(); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
