import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tasksForDate, applyMutation, validateRegistry } from './manage_tasks.mjs';

function task(id, extra = {}) {
  return { id, title: id, project: '房屋管理', owner: '房屋主管', kind: 'task',
    status: '待推进', date_precision: 'day', date_certainty: '已确认',
    planned_date: null, due_date: '2026-12-06', target_month: null,
    window_start: null, window_end: null, history: [], sources: [], ...extra };
}
function data(...tasks) { return { schema_version: 1, revision: 1, updated_date: '2026-12-01', tasks }; }

test('月份保持月份，未定不补日，建议不成为今日硬节点', () => {
  const d = data(task('month', { date_precision: 'month', due_date: null, target_month: '2027-01' }),
    task('undated', { date_precision: 'none', due_date: null, date_certainty: '待定' }),
    task('suggested', { date_certainty: '建议待采纳' }));
  assert.equal(tasksForDate(d, '2026-12-06').today.length, 0);
  assert.equal(tasksForDate(d, '2027-01-01').this_month[0].id, 'month');
  assert.equal(tasksForDate(d, '2026-12-06').undated[0].id, 'undated');
  assert.throws(() => validateRegistry(data(task('bad', { date_precision: 'month', target_month: '2027-01' }))));
});
test('完成、暂停、取消不再催；新完成可单独汇报进展', () => {
  const d = data(...['已完成', '已暂停', '已取消'].map((status, i) => task(`s${i}`, {
    status, completion_evidence: '本人反馈', history: [{ on: '2026-12-06', kind: 'user_update' }] })));
  const b = tasksForDate(d, '2026-12-06');
  assert.equal(b.today.length, 0); assert.equal(b.recent_progress.length, 3);
  assert.equal(tasksForDate(d, '2026-12-09').recent_progress.length, 0);
});
test('过期未反馈保留日期；本人改期写同一ID和历史，拒绝旧版本覆盖', () => {
  const d = data(task('a'));
  assert.equal(tasksForDate(d, '2026-12-07').follow_up[0].due_date, '2026-12-06');
  const n = applyMutation(d, { action: 'update', id: 'a', expected_revision: 1,
    on: '2026-12-07', source: '本人改期至12月13日', patch: { due_date: '2026-12-13' } });
  assert.equal(n.tasks.length, 1); assert.equal(n.tasks[0].history[0].changes.due_date.before, '2026-12-06');
  assert.equal(n.tasks[0].due_date, '2026-12-13');
  assert.throws(() => applyMutation(n, { action: 'update', id: 'a', expected_revision: 1,
    on: '2026-12-07', source: '旧进度', patch: { status: '已完成' } }));
  assert.equal(d.tasks[0].due_date, '2026-12-06');
});
test('只刷新交付证据时留存旧链接，保持原任务且不报成本人进展', () => {
  const d = data(task('preview', { status: '待确认', sources: ['旧版字幕.srt'] }));
  const op = { action: 'update', id: 'preview', expected_revision: 1,
    on: '2026-12-06', source: '小泽核对现行版', patch: { sources: ['现行字幕.srt', '现行成片.mp4'] } };
  const n = applyMutation(d, op), t = n.tasks[0];
  assert.equal(n.revision, 2);
  assert.equal(t.id, 'preview');
  assert.equal(t.status, '待确认');
  assert.equal(t.due_date, '2026-12-06');
  assert.deepEqual(t.sources, op.patch.sources);
  assert.deepEqual(t.history[0].changes.sources.before, ['旧版字幕.srt']);
  assert.equal(t.history[0].kind, 'source_refresh');
  assert.equal(tasksForDate(n, op.on).recent_progress.length, 0);
  assert.throws(() => applyMutation(d, { ...op, patch: { sources: [''] } }));
});
test('财务只在未来三天内明确到期，原入账日不是还款日', () => {
  const d = data(task('finance', { project: '个人财务', due_date: '2026-12-13' }));
  assert.equal(tasksForDate(d, '2026-12-09').upcoming.length, 0);
  assert.equal(tasksForDate(d, '2026-12-10').upcoming[0].id, 'finance');
  assert.equal(tasksForDate(d, '2026-12-13').today[0].id, 'finance');
  assert.equal(tasksForDate(d, '2026-12-14').follow_up.length, 0);
  const goal = data(task('saving', { project: '个人财务', kind: 'goal', due_date: '2027-05-31' }));
  assert.equal(tasksForDate(goal, '2027-05-31').today.length, 0);
});
test('同日父子不重复催，当天事项不受两项督促上限限制', () => {
  const d = data(task('parent'), task('child', { parent_id: 'parent' }), task('b'), task('c'), task('d'));
  const b = tasksForDate(d, '2026-12-06');
  assert.equal(b.today.length, 4); assert.ok(!b.today.some(t => t.id === 'parent'));
});
test('单独提醒日不改执行/截止日；跨桶父子去重仍保留父截止摘要', () => {
  const d = data(task('parent', { due_date: '2026-12-09' }), task('child', {
    parent_id: 'parent', due_date: '2026-12-06', reminder_date: '2026-12-04' }));
  assert.equal(tasksForDate(d, '2026-12-04').today[0].id, 'child');
  const b = tasksForDate(d, '2026-12-06');
  assert.ok(!b.upcoming.some(t => t.id === 'parent'));
  assert.equal(b.parent_context[0].due_date, '2026-12-09');
  assert.equal(d.tasks[1].due_date, '2026-12-06');
});
test('父项本人已确认完成/暂停时，未同步的子项不继续催', () => {
  const d = data(task('parent', { status: '已完成', completion_evidence: '本人确认全部收齐' }),
    task('child', { parent_id: 'parent' }));
  assert.equal(tasksForDate(d, '2026-12-06').today.length, 0);
});
test('无条件触发不催；日期区间不压成一天；拒绝错误日期和父子循环', () => {
  const d = data(task('trigger', { status: '待触发', kind: 'trigger', date_precision: 'none', due_date: null }),
    task('range', { date_precision: 'range', due_date: null, window_start: '2026-12-04', window_end: '2026-12-06' }));
  const b = tasksForDate(d, '2026-12-05');
  assert.equal(b.triggers.length, 1); assert.equal(b.today[0].id, 'range');
  assert.throws(() => validateRegistry(data(task('bad', { due_date: '2026-02-30' }))));
  assert.throws(() => validateRegistry(data(task('a', { parent_id: 'b' }), task('b', { parent_id: 'a' }))));
});
test('CLI原子写入、释放锁，并拒绝重复提交旧版本', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zerker-tasks-test-'));
  const file = path.join(tmp, 'tasks.json'), op = path.join(tmp, 'op.json');
  try {
    fs.writeFileSync(file, JSON.stringify(data(task('a'))));
    fs.writeFileSync(op, JSON.stringify({ action: 'update', id: 'a', expected_revision: 1,
      on: '2026-12-06', source: '本人确认完成', patch: { status: '已完成' } }));
    const cli = fileURLToPath(new URL('./manage_tasks.mjs', import.meta.url));
    const run = () => spawnSync(process.execPath, [cli, 'apply', '--file', file, '--operation', op], { encoding: 'utf8' });
    assert.equal(run().status, 0);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.revision, 2); assert.equal(saved.tasks[0].status, '已完成');
    assert.ok(!fs.existsSync(file + '.lock'));
    assert.equal(run().status, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved);
  } finally {
    const checked = path.resolve(tmp), expected = path.resolve(os.tmpdir()) + path.sep;
    if (!checked.startsWith(expected) || !path.basename(checked).startsWith('zerker-tasks-test-')) throw new Error('拒绝删除非测试目录');
    fs.rmSync(checked, { recursive: true });
  }
});
