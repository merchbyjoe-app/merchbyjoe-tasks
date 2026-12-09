// Data layer: one Supabase database, realtime subscription, offline queue with idempotent retry.
import { createClient } from '@supabase/supabase-js';

export const SUPABASE_URL = 'https://gsoevmgseyrhyqdjvpxy.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_m-pzT9rHQsjK-Wc6QkMKrg_-wO_I7ce'; // public key, safe in the app (RLS protects data)
export const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true } });

const QKEY = 'mbj_queue_v1', DKEY = 'mbj_device_id';
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));
export const newId = uuid;
export const deviceId = () => localStorage.getItem(DKEY) || (localStorage.setItem(DKEY, uuid()), localStorage.getItem(DKEY));

export const state = {
  user: null, tasks: new Map(), listeners: new Set(),
  net: navigator.onLine, realtime: 'connecting', db: 'unknown', lastSync: null,
  queue: JSON.parse(localStorage.getItem(QKEY) || '[]'), processing: false, lastError: null,
};
const emit = () => state.listeners.forEach(f => f());
export const subscribe = f => (state.listeners.add(f), () => state.listeners.delete(f));
const saveQ = () => { localStorage.setItem(QKEY, JSON.stringify(state.queue)); emit(); };
export const pending = () => state.queue.filter(o => o.status !== 'failed');
export const failed = () => state.queue.filter(o => o.status === 'failed');
const touchSync = () => { state.lastSync = new Date().toISOString(); };

// ---- loading + realtime ----
const recentDeleted = new Map();
export async function loadAll() {
  const started = Date.now();
  const { data, error } = await sb.from('tasks').select('*').is('deleted_at', null).order('created_at', { ascending: false });
  if (error) { state.db = 'error'; state.lastError = error.message; emit(); return; }
  state.db = 'ok';
  const fresh = new Map(data.map(t => [t.id, t]));
  for (const [id, t] of state.tasks) {
    const f = fresh.get(id);
    if (t._local || (t._rt && t._rt >= started - 2000 && (!f || (f.version ?? 0) <= (t.version ?? 0)))) fresh.set(id, t); // keep newer live/optimistic rows
  }
  for (const [id, ts] of recentDeleted) if (ts >= started - 2000) fresh.delete(id);
  state.tasks = fresh; touchSync(); emit();
}
let channel = null;
function applyRemote(row) {
  if (!row) return;
  if (row.deleted_at) { state.tasks.delete(row.id); recentDeleted.set(row.id, Date.now()); }
  else { const cur = state.tasks.get(row.id); if (!cur || (cur.version ?? 0) <= row.version || cur._local) state.tasks.set(row.id, { ...row, _rt: Date.now() }); }
  touchSync(); emit();
}
export function startRealtime() {
  if (channel) sb.removeChannel(channel);
  channel = sb.channel('tasks-live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'tasks' }, p => {
      if (p.eventType === 'DELETE') { state.tasks.delete(p.old.id); emit(); } else applyRemote(p.new);
    })
    .subscribe(status => { state.realtime = status === 'SUBSCRIBED' ? 'connected' : status.toLowerCase(); emit(); if (status === 'SUBSCRIBED') loadAll().then(processQueue); });
}
export async function pingDb() {
  const { error } = await sb.from('tasks').select('id', { head: true, count: 'estimated' }).limit(1);
  state.db = error ? 'error' : 'ok'; if (!error) touchSync(); emit();
  if (!error && state.user) sb.from('sync_status').upsert({ user_id: state.user.id, device_id: deviceId(), last_sync_at: state.lastSync, pending_ops: pending().length, failed_ops: failed().length, updated_at: new Date().toISOString() }).then(() => {});
}

// ---- user actions: optimistic local change + queued durable write ----
function enqueue(op) { state.queue.push({ opId: uuid(), tries: 0, status: 'pending', createdAt: new Date().toISOString(), ...op }); saveQ(); processQueue(); }

export function createTask({ title, category = 'general', priority = 'medium', deadline = null, description = null }) {
  const id = uuid();
  const row = { id, user_id: state.user.id, title: title.trim(), category: category.trim().toLowerCase() || 'general', priority, status: 'pending', deadline, description, notes: null, version: 0, source: 'android', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), _local: true };
  state.tasks.set(id, row);
  enqueue({ type: 'create', taskId: id, payload: { id, user_id: state.user.id, title: row.title, category: row.category, priority, deadline, description, source: 'android' } });
  return id;
}
export function updateTask(id, patch) {
  const cur = state.tasks.get(id); if (!cur) return;
  state.tasks.set(id, { ...cur, ...patch, _local: true });
  enqueue({ type: 'update', taskId: id, patch: { ...patch, source: 'android' }, baseVersion: cur.version });
}
export const completeTask = id => updateTask(id, { status: 'completed' });
export function deleteTask(id) {
  const cur = state.tasks.get(id); if (!cur) return;
  state.tasks.delete(id); emit();
  enqueue({ type: 'update', taskId: id, patch: { deleted_at: new Date().toISOString(), source: 'android' }, baseVersion: cur.version });
}
export function retryFailed(opId, discard = false) {
  const i = state.queue.findIndex(o => o.opId === opId); if (i < 0) return;
  if (discard) state.queue.splice(i, 1); else { state.queue[i].status = 'pending'; state.queue[i].tries = 0; state.queue[i].baseVersion = state.tasks.get(state.queue[i].taskId)?.version ?? state.queue[i].baseVersion; }
  saveQ(); loadAll().then(processQueue);
}

// ---- queue processor: sequential, idempotent, never duplicates ----
async function runOp(op) {
  if (op.type === 'create') {
    const { data, error } = await sb.from('tasks').insert(op.payload).select().single();
    if (!error) return { ok: true, row: data };
    if (error.code === '23505' && /tasks_pkey/.test(error.message)) { // same id already stored = earlier attempt succeeded
      const { data: ex } = await sb.from('tasks').select('*').eq('id', op.taskId).single(); return { ok: true, row: ex };
    }
    if (error.code === '23505') return { fail: 'An open task with the same title and deadline day already exists.' };
    return { retry: error.message, code: error.code };
  }
  // update: optimistic concurrency on version
  const { data, error } = await sb.from('tasks').update(op.patch).eq('id', op.taskId).eq('version', op.baseVersion).select();
  if (error) { if (error.code === '23505') return { fail: 'Duplicate of another open task.' }; return { retry: error.message, code: error.code }; }
  if (data && data.length) return { ok: true, row: data[0] };
  const { data: cur } = await sb.from('tasks').select('*').eq('id', op.taskId).maybeSingle();
  if (!cur) return { fail: 'Task no longer exists.' };
  const same = Object.keys(op.patch).filter(k => k !== 'source').every(k => String(cur[k] ?? '') === String(op.patch[k] ?? '') || (k === 'deleted_at' && cur.deleted_at));
  if (same) return { ok: true, row: cur };
  return { fail: 'Conflict: this task was changed elsewhere (version ' + cur.version + '). Retry to apply your change on top, or discard it.' };
}
export async function processQueue() {
  if (state.processing || !state.user || !navigator.onLine) return;
  state.processing = true; emit();
  try {
    for (const op of [...state.queue]) {
      if (op.status === 'failed') continue;
      const r = await runOp(op);
      const i = state.queue.findIndex(o => o.opId === op.opId); if (i < 0) continue;
      if (r.ok) { state.queue.splice(i, 1); if (r.row) { r.row._local = false; if (r.row.deleted_at) state.tasks.delete(r.row.id); else state.tasks.set(r.row.id, r.row); } touchSync(); state.lastError = null; saveQ(); }
      else if (r.fail) { state.queue[i].status = 'failed'; state.queue[i].error = r.fail; saveQ(); if (op.type === 'create') { state.tasks.delete(op.taskId); } }
      else { state.queue[i].tries++; state.queue[i].error = r.retry; state.lastError = r.retry; saveQ(); scheduleRetry(op.tries); break; } // network/db problem: stop, retry later, same ids
    }
  } finally { state.processing = false; emit(); }
}
let retryTimer = null;
function scheduleRetry(tries) { clearTimeout(retryTimer); retryTimer = setTimeout(processQueue, Math.min(30000, 1000 * 2 ** Math.min(tries, 5))); }

export async function loadHistory(taskId) {
  const { data } = await sb.from('activity_log').select('*').eq('task_id', taskId).order('created_at').order('id');
  return data || [];
}
window.addEventListener('online', () => { state.net = true; emit(); loadAll().then(processQueue); });
window.addEventListener('offline', () => { state.net = false; emit(); });
