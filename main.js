import './style.css';
import { sb, state, subscribe, loadAll, startRealtime, pingDb, createTask, updateTask, completeTask, deleteTask, retryFailed, processQueue, pending, failed, loadHistory } from './sync.js';

const $app = document.getElementById('app');
let tab = 'tasks', filter = 'open', detailId = null, history = [], loginErr = '';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = d => d ? new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '-';
const toLocalInput = d => { if (!d) return ''; const x = new Date(d); x.setMinutes(x.getMinutes() - x.getTimezoneOffset()); return x.toISOString().slice(0, 16); };

function loginView() {
  $app.innerHTML = `<header><h1>MerchByJoe</h1></header><main><div class="card"><h3>Sign in</h3>
  <input id="em" type="email" placeholder="Email" autocomplete="username" data-testid="email"/>
  <input id="pw" type="password" placeholder="Password" autocomplete="current-password" data-testid="password"/>
  <button class="primary" id="go" data-testid="login">Sign in</button><div class="err" id="le">${esc(loginErr)}</div></div></main>`;
  document.getElementById('go').onclick = async () => {
    const { error } = await sb.auth.signInWithPassword({ email: em.value.trim(), password: pw.value });
    if (error) { loginErr = error.message; loginView(); }
  };
}
function counts() {
  const t = [...state.tasks.values()]; const open = t.filter(x => x.status === 'pending' || x.status === 'in_progress');
  const now = Date.now(), day = new Date().toDateString();
  return { total: t.length, open: open.length, completed: t.filter(x => x.status === 'completed').length,
    overdue: open.filter(x => x.deadline && new Date(x.deadline) < now).length,
    today: open.filter(x => x.deadline && new Date(x.deadline).toDateString() === day).length,
    doneToday: t.filter(x => x.status === 'completed' && x.completed_at && new Date(x.completed_at).toDateString() === day).length,
    byPriority: ['urgent', 'high', 'medium', 'low'].map(p => [p, open.filter(x => x.priority === p).length]) };
}
function taskRow(t) {
  const done = t.status === 'completed';
  return `<div class="card task ${done ? 'done' : ''}" data-id="${t.id}" data-testid="task-row" data-status="${t.status}">
   <input type="checkbox" class="chk" data-act="toggle" data-id="${t.id}" ${done ? 'checked' : ''} aria-label="Complete" data-testid="complete-box"/>
   <div style="flex:1" data-act="open" data-id="${t.id}"><div class="title" data-testid="task-title">${esc(t.title)}</div>
   <div class="meta"><span class="badge p-${t.priority}">${t.priority}</span><span class="badge">${esc(t.category)}</span><span>${t.deadline ? 'Due ' + fmt(t.deadline) : 'No deadline'}</span><span data-testid="task-status">${t.status}</span>${t._local ? '<span>⏳ syncing</span>' : ''}</div></div></div>`;
}
function tasksView() {
  let list = [...state.tasks.values()];
  if (filter === 'open') list = list.filter(t => t.status === 'pending' || t.status === 'in_progress');
  if (filter === 'completed') list = list.filter(t => t.status === 'completed');
  list.sort((a, b) => (a.status === 'completed') - (b.status === 'completed') || (a.deadline ? new Date(a.deadline) : 9e15) - (b.deadline ? new Date(b.deadline) : 9e15));
  return `<div class="card"><input id="nt" placeholder="New task title" data-testid="new-title"/>
   <div class="row"><select id="np" data-testid="new-priority"><option>medium</option><option>high</option><option>urgent</option><option>low</option></select>
   <input id="nc" placeholder="Category" value="general"/></div><input id="nd" type="datetime-local"/>
   <button class="primary" id="add" data-testid="add">Add task</button> <span class="err" id="ne"></span></div>
   <div class="row" style="margin:6px 0">${['open', 'completed', 'all'].map(f => `<button class="link" data-act="filter" data-f="${f}" style="${filter === f ? 'font-weight:700' : ''}">${f}</button>`).join('')}</div>
   ${list.map(taskRow).join('') || '<div class="card">No tasks.</div>'}`;
}
function detailView() {
  const t = state.tasks.get(detailId); if (!t) { detailId = null; return tasksView(); }
  return `<button class="link" data-act="back">← Back</button><div class="card"><input id="dt" value="${esc(t.title)}"/>
  <div class="row"><select id="dp">${['low', 'medium', 'high', 'urgent'].map(p => `<option ${p === t.priority ? 'selected' : ''}>${p}</option>`).join('')}</select>
  <select id="ds">${['pending', 'in_progress', 'completed', 'cancelled'].map(p => `<option ${p === t.status ? 'selected' : ''}>${p}</option>`).join('')}</select></div>
  <input id="dc" value="${esc(t.category)}"/><input id="dd" type="datetime-local" value="${toLocalInput(t.deadline)}"/>
  <textarea id="dn" rows="3" placeholder="Notes">${esc(t.notes || '')}</textarea>
  <button class="primary" data-act="save" data-id="${t.id}">Save</button> <button class="link" data-act="del" data-id="${t.id}">Delete</button>
  <div class="meta">ID ${t.id} · v${t.version} · updated ${fmt(t.updated_at)} · via ${esc(t.source)}</div></div>
  <div class="card"><b>History</b><table data-testid="history">${history.map(h => `<tr><td>${fmt(h.created_at)}</td><td>${h.operation}</td><td>${esc(h.actor)}</td><td>${esc(Object.entries(h.changes || {}).map(([k, v]) => v && typeof v === 'object' && 'new' in v ? `${k}: ${v.old ?? '-'} → ${v.new ?? '-'}` : `${k}: ${v}`).join('; '))}</td></tr>`).join('')}</table></div>`;
}
function dashView() {
  const c = counts();
  return `<div class="card">${[['Open', c.open], ['Completed', c.completed], ['Overdue', c.overdue], ['Due today', c.today], ['Done today', c.doneToday], ['Total', c.total]].map(([k, v]) => `<div class="stat">${k}<b>${v}</b></div>`).join('')}</div>
  <div class="card"><b>Open by priority</b><br>${c.byPriority.map(([p, n]) => `<span class="badge p-${p}">${p}: ${n}</span> `).join('')}</div>`;
}
function syncView() {
  const q = pending(), f = failed();
  const row = (k, v, ok) => `<tr><td>${k}</td><td class="${ok === true ? 'ok-t' : ok === false ? 'err' : ''}" data-testid="sync-${k.toLowerCase().replace(/[^a-z]+/g, '-')}">${v}</td></tr>`;
  return `<div class="card"><table>
  ${row('Cloud connection', state.net && state.realtime === 'connected' ? 'Connected (live)' : state.net ? 'Realtime: ' + state.realtime : 'Offline', state.net && state.realtime === 'connected')}
  ${row('Database connection', state.db === 'ok' ? 'OK' : state.db, state.db === 'ok')}
  ${row('Last successful sync', state.lastSync ? fmt(state.lastSync) : 'never')}
  ${row('Pending offline changes', q.length, q.length === 0 ? true : undefined)}
  ${row('Failed operations', f.length, f.length === 0 ? true : false)}
  ${row('Synchronized tasks', [...state.tasks.values()].filter(t => !t._local).length)}
  </table>${state.lastError ? `<div class="err">Last error: ${esc(state.lastError)} (auto-retrying)</div>` : ''}
  <button class="primary" data-act="syncnow">Sync now</button></div>
  ${f.map(o => `<div class="card"><b>${o.type}</b> ${esc(state.tasks.get(o.taskId)?.title || o.taskId)}<div class="err">${esc(o.error)}</div><button class="link" data-act="retry" data-op="${o.opId}">Retry</button><button class="link" data-act="discard" data-op="${o.opId}">Discard</button></div>`).join('')}`;
}
function appView() {
  const body = tab === 'tasks' ? (detailId ? detailView() : tasksView()) : tab === 'dash' ? dashView() : syncView();
  const keep = ['nt', 'nc', 'nd', 'np'].map(id => [id, document.getElementById(id)?.value]);
  const focus = document.activeElement?.id;
  $app.innerHTML = `<header><h1>MerchByJoe Tasks</h1><span class="dot ${state.net && state.realtime === 'connected' ? 'ok' : ''}" data-testid="live-dot" title="live sync"></span>
  <button class="link" style="color:#fff" data-act="logout">Sign out</button></header>
  <nav>${[['tasks', 'Tasks'], ['dash', 'Dashboard'], ['sync', 'Sync' + (pending().length || failed().length ? ' •' : '')]].map(([k, l]) => `<button class="${tab === k ? 'on' : ''}" data-act="tab" data-t="${k}" data-testid="tab-${k}">${l}</button>`).join('')}</nav><main>${body}</main>`;
  for (const [id, v] of keep) { const el = document.getElementById(id); if (el && v !== undefined && !detailId) el.value = v; }
  if (focus && document.getElementById(focus)) document.getElementById(focus).focus();
}
$app.addEventListener('click', async e => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  const a = el.dataset.act, id = el.dataset.id;
  if (a === 'tab') { tab = el.dataset.t; detailId = null; appView(); }
  else if (a === 'filter') { filter = el.dataset.f; appView(); }
  else if (a === 'toggle') { e.stopPropagation(); const t = state.tasks.get(id); t.status === 'completed' ? updateTask(id, { status: 'pending' }) : completeTask(id); }
  else if (a === 'open') { detailId = id; history = []; appView(); history = await loadHistory(id); appView(); }
  else if (a === 'back') { detailId = null; appView(); }
  else if (a === 'save') updateTask(id, { title: dt.value.trim(), priority: dp.value, status: ds.value, category: dc.value.trim().toLowerCase(), deadline: dd.value ? new Date(dd.value).toISOString() : null, notes: dn.value || null }), detailId = null, appView();
  else if (a === 'del') { if (confirm('Delete this task? (history is kept)')) { deleteTask(id); detailId = null; appView(); } }
  else if (a === 'logout') { await sb.auth.signOut(); }
  else if (a === 'syncnow') { await loadAll(); await pingDb(); processQueue(); }
  else if (a === 'retry') retryFailed(el.dataset.op); else if (a === 'discard') retryFailed(el.dataset.op, true);
});
$app.addEventListener('click', e => {
  if (e.target.id !== 'add') return;
  const title = nt.value.trim(); if (!title) { ne.textContent = 'Title is required'; return; }
  createTask({ title, priority: np.value, category: nc.value, deadline: nd.value ? new Date(nd.value).toISOString() : null });
  nt.value = ''; nd.value = ''; ne.textContent = '';
});
subscribe(() => { if (state.user) { const f = document.activeElement; if (f && f.tagName === 'INPUT' && f.type !== 'checkbox' && detailId) return; appView(); } });

async function boot() {
  const { data } = await sb.auth.getSession();
  const onUser = async user => {
    state.user = user;
    if (!user) { loginView(); return; }
    appView(); await loadAll(); startRealtime(); processQueue(); pingDb();
  };
  sb.auth.onAuthStateChange((_ev, session) => { if ((session?.user?.id || null) !== (state.user?.id || null)) onUser(session?.user || null); });
  await onUser(data.session?.user || null);
  setInterval(pingDb, 30000);
}
boot();
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) { /* offline shell can be added later; data layer already queues offline writes */ }
