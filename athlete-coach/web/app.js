// Stride Coach — client. Plain ES modules, no build step.

const state = {
  athlete: null,
  me: null, // /api/me: email, simulator, integrations, vapidPublicKey, devicePaired
  simulator: false,
  plan: null,
  pending: [],
  lastResult: null,
  view: 'week', // 'week' | 'plan' | 'settings'
};

const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');
const sheet = $('#sheet');

// ---- API ----------------------------------------------------------------------

async function api(method, path, body) {
  const write = method !== 'GET';
  const res = await fetch(path, {
    method,
    headers: write ? { 'content-type': 'application/json' } : {},
    body: write ? JSON.stringify(body ?? {}) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.details?.join('; ') || data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function refresh() {
  const [plan, pending, recent] = await Promise.all([
    api('GET', '/api/me/plan'),
    api('GET', '/api/me/checkins?status=pending'),
    api('GET', '/api/me/checkins'),
  ]);
  state.plan = plan;
  state.pending = pending;
  state.lastResult = recent.find((c) => c.status === 'completed') ?? null;
  render();
}

// ---- Helpers --------------------------------------------------------------------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const todayStr = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: state.athlete?.timezone || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const dayLabel = (day, opts = { weekday: 'short', day: 'numeric', month: 'short' }) =>
  new Date(`${day}T12:00:00`).toLocaleDateString(undefined, opts);
const addDays = (day, n) => {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const sessions = () => (state.plan ? state.plan.weeks.flatMap((w) => w.sessions).sort((a, b) => a.date.localeCompare(b.date)) : []);

const TYPE_LABEL = {
  easy: 'Easy', long: 'Long run', tempo: 'Tempo', intervals: 'Intervals', recovery: 'Recovery',
  cross: 'Cross-train', rest: 'Rest', race: 'Race',
};
const STATUS_LABEL = { planned: '', completed: 'Done', missed: 'Missed', modified: 'Adjusted', skipped: 'Skipped' };
const PHASE_LABEL = { base: 'Base', build: 'Build', peak: 'Peak', taper: 'Taper' };

function toast(msg, ms = 4000) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

// ---- Rendering ---------------------------------------------------------------------

function verifyBanner() {
  if (state.me?.emailVerified) return '';
  return `
    <article class="card banner">
      <p><strong>Confirm your email.</strong> We sent a link to ${esc(state.me?.email)}. We use it for password resets and account notices.</p>
      <button class="btn small" data-action="resend-verify">Send it again</button>
    </article>`;
}

function render() {
  if (!state.plan) return renderSetup();
  app.innerHTML = `
    ${verifyBanner()}
    ${state.pending.map(pendingCard).join('')}
    ${todayCard()}
    <nav class="tabs" role="tablist">
      ${tab('week', 'Next 7 days')}${tab('plan', 'Full plan')}${tab('settings', 'Settings')}
    </nav>
    <section id="view">${state.view === 'week' ? weekView() : state.view === 'plan' ? planView() : settingsView()}</section>
    ${state.lastResult ? lastResultCard(state.lastResult) : ''}
    ${state.simulator ? simulatorCard() : ''}
  `;
  bind();
}

const tab = (id, label) => `<button role="tab" class="tab ${state.view === id ? 'on' : ''}" data-view="${id}" aria-selected="${state.view === id}">${label}</button>`;

function pendingCard(c) {
  const w = c.workout;
  const min = Math.round(w.durationSec / 60);
  const km = w.distanceM ? ` · ${(w.distanceM / 1000).toFixed(1)} km` : '';
  const hr = w.avgHr ? ` · ${w.avgHr} bpm avg` : '';
  return `
    <article class="card pending">
      <div class="eyebrow">Workout finished · ${source(w)}</div>
      <h2>${esc(TYPE_LABEL[sessionFor(w)?.type] ?? 'Workout')} · ${min} min${km}${hr}</h2>
      <p>How did it go? A few quick questions and I'll tune the rest of your week.</p>
      <button class="btn primary" data-checkin="${c.id}">Start check-in</button>
    </article>`;
}

/**
 * Where a workout came from, with the attribution Garmin and Strava require:
 * Garmin-recorded data names Garmin and the device; Strava data links back
 * with "View on Strava".
 */
function source(w) {
  const device = w.deviceName ? esc(/garmin/i.test(w.deviceName) ? w.deviceName : w.provider === 'garmin' ? `Garmin ${w.deviceName}` : w.deviceName) : '';
  if (w.provider === 'strava') {
    const via = device ? `${device} via Strava` : 'Strava';
    return `${via} · <a class="strava-link" href="https://www.strava.com/activities/${encodeURIComponent(w.externalId)}" target="_blank" rel="noopener">View on Strava</a>`;
  }
  if (w.provider === 'garmin') return device || 'Garmin';
  return esc({ apple: 'Apple Watch', simulator: 'Simulator' }[w.provider] ?? w.provider);
}

const sessionFor = (w) => sessions().find((s) => s.id === w.plannedSessionId);

function todayCard() {
  const today = todayStr();
  const s = sessions().find((x) => x.date === today);
  const next = sessions().find((x) => x.date > today && x.type !== 'rest');
  const race = state.plan.goal;
  const daysToRace = Math.round((new Date(`${race.raceDate}T12:00:00`) - new Date(`${today}T12:00:00`)) / 86400000);
  return `
    <article class="card today">
      <div class="row between">
        <div class="eyebrow">Today · ${dayLabel(today, { weekday: 'long', day: 'numeric', month: 'long' })}</div>
        <div class="chip">${daysToRace} days to race</div>
      </div>
      ${s ? sessionBlock(s, true) : `<h2>Rest day</h2><p class="muted">Nothing planned. ${next ? `Next up: ${esc(TYPE_LABEL[next.type])} on ${dayLabel(next.date, { weekday: 'long' })}.` : ''}</p>`}
    </article>`;
}

function sessionBlock(s, big = false) {
  const status = STATUS_LABEL[s.status];
  return `
    <div class="session type-${s.type} ${s.status}">
      <div class="row between">
        <${big ? 'h2' : 'h3'}>${esc(TYPE_LABEL[s.type])}${s.durationMin ? ` <span class="muted">· ${s.durationMin} min</span>` : ''}</${big ? 'h2' : 'h3'}>
        ${status ? `<span class="badge ${s.status}">${status}</span>` : ''}
      </div>
      <p>${esc(s.description)}${s.targetRpe ? ` <span class="muted">· effort ${s.targetRpe}/10</span>` : ''}</p>
      ${s.note ? `<p class="note">↻ ${esc(s.note)}</p>` : ''}
    </div>`;
}

function weekView() {
  const today = todayStr();
  const days = Array.from({ length: 7 }, (_, i) => addDays(today, i + 1));
  const byDay = new Map();
  for (const s of sessions()) if (!byDay.has(s.date)) byDay.set(s.date, s);
  return `<ol class="days">${days
    .map((d) => {
      const s = byDay.get(d);
      return `<li class="day"><div class="date"><b>${dayLabel(d, { weekday: 'short' })}</b><span>${dayLabel(d, { day: 'numeric' })}</span></div>
        <div class="grow">${s ? sessionBlock(s) : '<p class="muted rest">Rest</p>'}</div></li>`;
    })
    .join('')}</ol>`;
}

function planView() {
  const g = state.plan.goal;
  const raceName = { '5k': '5K', '10k': '10K', half: 'Half marathon', marathon: 'Marathon' }[g.race];
  return `
    <p class="muted">${esc(raceName)} on ${dayLabel(g.raceDate, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} · ${g.daysPerWeek} days a week · plan v${state.plan.version}</p>
    ${state.plan.weeks
      .filter((w) => w.sessions.length)
      .map((w) => {
        const vol = w.sessions.reduce((n, s) => n + (s.durationMin || 0), 0);
        return `<details class="week" ${w.sessions.some((s) => s.date <= addDays(todayStr(), 6) && s.date >= todayStr()) ? 'open' : ''}>
          <summary><span>Week ${w.index + 1} · ${dayLabel(w.startDate, { day: 'numeric', month: 'short' })}</span>
          <span class="chip phase-${w.phase}">${PHASE_LABEL[w.phase]}${w.recovery ? ' · recovery' : ''}</span>
          <span class="muted">${Math.floor(vol / 60)}h${String(vol % 60).padStart(2, '0')}</span></summary>
          <ol class="days compact">${w.sessions
            .map((s) => `<li class="day"><div class="date"><b>${dayLabel(s.date, { weekday: 'short' })}</b><span>${dayLabel(s.date, { day: 'numeric' })}</span></div><div class="grow">${sessionBlock(s)}</div></li>`)
            .join('')}</ol>
        </details>`;
      })
      .join('')}
    <button class="btn ghost" data-action="new-plan">Start a new plan</button>`;
}

function settingsView() {
  const a = state.athlete;
  const me = state.me;
  const provider = (id, name, blurb) => {
    const linked = a.links?.[id];
    const available = me.integrations?.[id];
    return `
      <div class="card flat">
        <div class="row between"><h3>${name}</h3>${linked ? '<span class="badge completed">Connected</span>' : ''}</div>
        <p class="muted">${blurb}</p>
        ${
          id === 'garmin' && linked && me.garminMissingActivityPermission
            ? `<p class="error small">Activity sharing is switched off for Stride Coach in Garmin Connect, so no workouts will arrive. Turn on "Activities" for Stride Coach in Garmin Connect, or disconnect and connect again.</p>`
            : ''
        }
        ${
          linked
            ? `<button class="btn" data-disconnect="${id}">Disconnect</button>`
            : available
              ? `<a class="btn primary link" href="/api/me/connect/${id}">Connect ${name}</a>`
              : `<p class="small muted">Not set up on this server yet.</p>`
        }
      </div>`;
  };
  const pushState = pushStatus();
  return `
    ${provider('garmin', 'Garmin', 'Finished activities arrive automatically when your watch syncs with Garmin Connect.')}
    ${provider('strava', 'Strava', 'Works with any device that syncs to Strava: COROS, Polar, Wahoo, Suunto and more. Strava only lets apps keep its data for 7 days, so Strava workouts disappear from your history here after a week; your plan is not affected.')}
    <div class="card flat">
      <div class="row between"><h3>Apple Watch</h3>${me.devicePaired ? '<span class="badge completed">Paired</span>' : ''}</div>
      <p class="muted">Install the Stride Coach iPhone app and sign in. It pairs itself and sends finished workouts from Apple Health here.</p>
      ${me.devicePaired ? '<button class="btn" data-action="unpair">Unpair iPhone</button>' : ''}
    </div>
    <div class="card flat">
      <h3>Notifications</h3>
      <p class="muted">Get a nudge on this device when a workout finishes, even when the app is closed.</p>
      ${
        pushState === 'unsupported'
          ? '<p class="small muted">This browser does not support notifications. On iPhone, add Stride Coach to your Home Screen first.</p>'
          : pushState === 'denied'
            ? '<p class="small muted">Notifications are blocked for this site in your browser settings.</p>'
            : `<button class="btn" data-action="push" ${me.vapidPublicKey ? '' : 'disabled'}>${state.pushOn ? 'Turn off on this device' : 'Turn on'}</button>`
      }
    </div>
    <div class="card flat">
      <h3>Profile</h3>
      <form class="stack" data-form="profile">
        <label>Name <input name="name" value="${esc(a.name)}" maxlength="80" /></label>
        <div class="inline">
          <label>Max HR <input name="maxHr" type="number" min="120" max="230" value="${esc(a.maxHr ?? '')}" /></label>
          <label>Resting HR <input name="restingHr" type="number" min="30" max="100" value="${esc(a.restingHr ?? '')}" /></label>
        </div>
        <label>Time zone <input name="timezone" value="${esc(a.timezone)}" list="tz-list" /></label>
        <datalist id="tz-list">${timeZones().map((z) => `<option value="${esc(z)}">`).join('')}</datalist>
        <button class="btn">Save</button>
      </form>
    </div>
    <div class="card flat">
      <h3>Your data</h3>
      <p class="muted">Download everything we hold about you, or delete your account. Deleting disconnects Garmin and Strava and removes all your data for good.</p>
      <div class="row">
        <a class="btn link" href="/api/me/export" download>Download my data</a>
        <button class="btn danger" data-action="delete-account">Delete account…</button>
      </div>
      <form class="stack" data-form="delete" hidden>
        <label>Type your password to confirm <input name="password" type="password" autocomplete="current-password" required /></label>
        <button class="btn danger">Delete my account and data</button>
      </form>
    </div>
    <div class="row between small muted"><span>Signed in as ${esc(me.email)}</span><button class="btn ghost small" data-action="logout">Sign out</button></div>
    ${footer()}`;
}

function footer() {
  const support = state.me?.supportEmail;
  return `<p class="center small muted footer"><a href="/privacy">Privacy policy</a>${support ? ` · Help: <a href="mailto:${esc(support)}">${esc(support)}</a>` : ''}</p>`;
}

const timeZones = () => (Intl.supportedValuesOf ? Intl.supportedValuesOf('timeZone') : []);

function simulatorCard() {
  return `
    <article class="card flat sim">
      <h3>Device simulator</h3>
      <p class="muted">Send the payload a Garmin watch would push when a workout ends.</p>
      <div class="row wrap">
        <button class="btn" data-sim="as_planned">Today's session</button>
        <button class="btn" data-sim="hot_day">Hot, hard day</button>
        <button class="btn" data-sim="long_run">Long run</button>
      </div>
    </article>`;
}

function lastResultCard(c) {
  return `<article class="card flat"><div class="eyebrow">Last check-in · ${dayLabel(c.completedAt.slice(0, 10))}</div>${resultBody(c.result, true)}</article>`;
}

function resultBody(r, compact = false) {
  const recs = compact ? r.recommendations.filter((x) => x.priority !== 'low').slice(0, 3) : r.recommendations;
  return `
    <h2>${esc(r.summary)}</h2>
    <div class="stats">
      ${stat('Readiness', `${r.load.readiness}`, readinessWord(r.load.readiness))}
      ${stat('Session load', r.load.sessionLoad, 'RPE × min')}
      ${stat('7-day load', r.load.acute7d, r.load.acwr ? `ratio ${r.load.acwr}` : 'building history')}
    </div>
    ${r.adjustments.length ? `<h3>Plan changes</h3><ul class="changes">${r.adjustments.map(change).join('')}</ul>` : ''}
    ${recs.length ? `<h3>What to do next</h3><ul class="recs">${recs.map(rec).join('')}</ul>` : ''}
    ${compact ? '' : '<p class="fine">Guidance is general training advice, not medical advice. If pain persists, see a professional.</p>'}`;
}

const stat = (label, value, sub) => `<div class="stat"><span class="label">${label}</span><b>${esc(value)}</b><span class="sub">${esc(sub)}</span></div>`;
const readinessWord = (n) => (n >= 75 ? 'fresh' : n >= 55 ? 'ok' : n >= 40 ? 'tired' : 'very tired');

function change(a) {
  const fmt = (x) => (x.type === 'rest' ? 'Rest' : `${TYPE_LABEL[x.type]} ${x.durationMin} min`);
  const what = a.kind === 'reschedule' ? `${fmt(a.before)}: ${dayLabel(a.date, { weekday: 'short' })} → ${dayLabel(a.newDate, { weekday: 'short' })}` : `${fmt(a.before)} → <b>${fmt(a.after)}</b>`;
  return `<li><span class="when">${dayLabel(a.date, { weekday: 'short', day: 'numeric' })}</span><div><div>${what}</div><div class="muted small">${esc(a.reason)}</div></div></li>`;
}

function rec(r) {
  const icon = { recovery: '🛌', nutrition: '🍝', hydration: '💧', sleep: '🌙', injury: '🩹', training: '📈', mobility: '🧘' }[r.category] ?? '•';
  return `<li class="prio-${r.priority}"><span class="icon" aria-hidden="true">${icon}</span><div><b>${esc(r.title)}</b><div class="small">${esc(r.detail)}</div></div></li>`;
}

// ---- Setup ---------------------------------------------------------------------------

function renderForgot(message = '', error = '') {
  app.innerHTML = `
    <article class="card auth">
      <h2>Reset your password</h2>
      <p class="muted">Enter the email you signed up with and we'll send you a link to choose a new password.</p>
      <form class="stack" data-auth="forgot">
        <label>Email <input name="email" type="email" autocomplete="email" required /></label>
        <p class="error" ${error ? '' : 'hidden'}>${esc(error)}</p>
        <p class="ok" ${message ? '' : 'hidden'}>${esc(message)}</p>
        <button class="btn primary">Send reset link</button>
      </form>
      <p class="center small"><button class="btn ghost small" data-auth-switch="login">Back to sign in</button></p>
    </article>`;
  const form = app.querySelector('form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/auth/forgot-password', Object.fromEntries(new FormData(form)));
      renderForgot('If an account uses that email, a reset link is on its way. It works for one hour.');
    } catch (err) {
      renderForgot('', err.message);
    }
  };
  app.querySelector('[data-auth-switch]').onclick = () => renderAuth('login');
}

function renderReset(token, error = '') {
  app.innerHTML = `
    <article class="card auth">
      <h2>Choose a new password</h2>
      <form class="stack" data-auth="reset">
        <label>New password <input name="password" type="password" autocomplete="new-password" minlength="10" required /></label>
        <p class="small muted">At least 10 characters. You'll be signed out everywhere else.</p>
        <p class="error" ${error ? '' : 'hidden'}>${esc(error)}</p>
        <button class="btn primary">Save password</button>
      </form>
    </article>`;
  const form = app.querySelector('form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/api/auth/reset-password', { token, password: new FormData(form).get('password') });
      await start();
      toast('Password changed. You are signed in.');
    } catch (err) {
      renderReset(token, err.message);
    }
  };
}

function renderAuth(mode = 'signup', error = '') {
  const signup = mode === 'signup';
  app.innerHTML = `
    <article class="card auth">
      <div class="eyebrow">${signup ? 'Welcome' : 'Welcome back'}</div>
      <h2>${signup ? 'Training that listens to you' : 'Sign in'}</h2>
      ${signup ? '<p class="muted">Connect your watch, check in after each workout, and get a plan that adapts to how you actually feel.</p>' : ''}
      <form class="stack" data-auth="${mode}">
        ${signup ? '<label>Name <input name="name" autocomplete="name" maxlength="80" required /></label>' : ''}
        <label>Email <input name="email" type="email" autocomplete="email" required /></label>
        <label>Password <input name="password" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" minlength="${signup ? 10 : 1}" required /></label>
        ${signup ? '<p class="small muted">At least 10 characters.</p>' : ''}
        <p class="error" ${error ? '' : 'hidden'}>${esc(error)}</p>
        <button class="btn primary">${signup ? 'Create account' : 'Sign in'}</button>
      </form>
      ${signup ? '' : '<p class="center small"><button class="btn ghost small" data-action="forgot">Forgot your password?</button></p>'}
      <p class="center small">${signup ? 'Already have an account?' : 'New here?'} <button class="btn ghost small" data-auth-switch="${signup ? 'login' : 'signup'}">${signup ? 'Sign in' : 'Create an account'}</button></p>
    </article>
    ${footer()}`;
  const forgot = app.querySelector('[data-action="forgot"]');
  if (forgot) forgot.onclick = renderForgot;
  const form = app.querySelector('form[data-auth]');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const btn = form.querySelector('button');
    btn.disabled = true;
    try {
      if (signup) await api('POST', '/api/auth/signup', { ...data, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
      else await api('POST', '/api/auth/login', data);
      await start();
    } catch (err) {
      renderAuth(mode, err.message);
    }
  };
  app.querySelector('[data-auth-switch]').onclick = (e) => renderAuth(e.target.dataset.authSwitch);
}

function renderSetup() {
  const defaultDate = addDays(todayStr(), 7 * 14);
  app.innerHTML = `
    <article class="card">
      <div class="eyebrow">Let's build your plan</div>
      <h2>What are you training for?</h2>
      <form data-form="plan" class="stack">
        <fieldset class="seg"><legend>Race</legend>
          ${['5k', '10k', 'half', 'marathon'].map((r, i) => `<label><input type="radio" name="race" value="${r}" ${i === 2 ? 'checked' : ''}/><span>${{ '5k': '5K', '10k': '10K', half: 'Half', marathon: 'Marathon' }[r]}</span></label>`).join('')}
        </fieldset>
        <label>Race date <input type="date" name="raceDate" required min="${addDays(todayStr(), 7)}" value="${defaultDate}" /></label>
        <label>Days a week you can train <input type="range" name="daysPerWeek" min="3" max="7" value="5" data-mirror /><output>5</output></label>
        <label>Running per week right now (minutes) <input type="number" name="currentWeeklyMin" min="0" max="1200" value="180" required /></label>
        <button class="btn primary">Create my plan</button>
      </form>
    </article>`;
  bind();
}

// ---- Check-in flow -----------------------------------------------------------------------

async function openCheckIn(id) {
  const c = await api('GET', `/api/checkins/${id}`);
  const answers = {};
  let i = 0;
  let first = true;
  $('#toast').hidden = true;

  const visible = () => c.questions.filter((q) => !q.showIf || answers[q.showIf.questionId] === q.showIf.equals);

  const draw = () => {
    const qs = visible();
    const q = qs[i];
    const pct = Math.round((i / qs.length) * 100);
    sheet.innerHTML = `
      <div class="sheet-inner ${first ? 'enter' : ''}" role="dialog" aria-modal="true" aria-label="Post-workout check-in">
        <div class="row between"><button class="btn ghost small" data-act="back" ${i === 0 ? 'disabled' : ''}>← Back</button>
          <span class="muted small">${i + 1} of ${qs.length}</span>
          <button class="btn ghost small" data-act="close" aria-label="Close">✕</button></div>
        <div class="progress"><span></span></div>
        <h2 class="q">${esc(q.prompt)}</h2>
        ${q.help ? `<p class="muted">${esc(q.help)}</p>` : ''}
        <div class="answer">${input(q, answers[q.id])}</div>
        <p class="error" hidden></p>
      </div>`;
    sheet.querySelector('.progress span').style.width = `${pct}%`; // CSSOM, allowed by the CSP
    sheet.hidden = false;
    first = false;
    document.body.classList.add('locked');
    sheet.querySelector('[data-value], textarea, button.primary')?.focus();
  };

  const next = async (value) => {
    const qs = visible();
    const q = qs[i];
    if (value !== undefined) answers[q.id] = value;
    // A changed answer can hide follow-ups; drop their stale answers.
    for (const k of Object.keys(answers)) if (!visible().some((x) => x.id === k)) delete answers[k];
    const qs2 = visible();
    if (i + 1 < qs2.length) {
      i += 1;
      draw();
      return;
    }
    sheet.innerHTML = '<div class="sheet-inner"><p class="center muted">Updating your plan…</p></div>';
    try {
      const done = await api('POST', `/api/checkins/${id}/answers`, answers);
      showResult(done);
    } catch (e) {
      draw();
      const err = sheet.querySelector('.error');
      err.textContent = e.message;
      err.hidden = false;
    }
  };

  sheet.onclick = (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.act === 'close') return closeSheet();
    if (t.dataset.act === 'back') {
      i = Math.max(0, i - 1);
      return draw();
    }
    if (t.dataset.value !== undefined) {
      const q = visible()[i];
      const raw = t.dataset.value;
      return next(q.kind === 'scale' ? Number(raw) : q.kind === 'yesno' ? raw === 'true' : raw);
    }
    if (t.dataset.act === 'text') {
      const v = sheet.querySelector('textarea').value.trim();
      return next(v || undefined);
    }
  };
  draw();
}

function input(q, current) {
  switch (q.kind) {
    case 'scale': {
      const nums = Array.from({ length: q.max - q.min + 1 }, (_, k) => q.min + k);
      return `<div class="scale n${nums.length}">${nums.map((n) => `<button class="opt ${current === n ? 'on' : ''}" data-value="${n}">${n}</button>`).join('')}</div>
        <div class="row between small muted"><span>${esc(q.minLabel ?? '')}</span><span>${esc(q.maxLabel ?? '')}</span></div>`;
    }
    case 'yesno':
      return `<div class="row"><button class="opt big ${current === true ? 'on' : ''}" data-value="true">Yes</button><button class="opt big ${current === false ? 'on' : ''}" data-value="false">No</button></div>`;
    case 'choice':
      return `<div class="choices">${q.options.map((o) => `<button class="opt ${current === o.value ? 'on' : ''}" data-value="${esc(o.value)}">${esc(o.label)}</button>`).join('')}</div>`;
    case 'text':
      return `<textarea rows="3" placeholder="Optional">${esc(current ?? '')}</textarea><button class="btn primary" data-act="text">Finish check-in</button>`;
  }
  return '';
}

function showResult(c) {
  sheet.innerHTML = `
    <div class="sheet-inner result">
      <div class="row between"><div class="eyebrow">Check-in complete</div><button class="btn ghost small" data-act="close" aria-label="Close">✕</button></div>
      ${resultBody(c.result)}
      <button class="btn primary" data-act="close">See my plan</button>
    </div>`;
  sheet.onclick = (e) => {
    if (e.target.closest('[data-act="close"]')) closeSheet();
  };
}

function closeSheet() {
  sheet.hidden = true;
  sheet.innerHTML = '';
  document.body.classList.remove('locked');
  refresh();
}

// ---- Events ------------------------------------------------------------------------------

function bind() {
  app.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => ((state.view = b.dataset.view), render())));
  app.querySelectorAll('[data-checkin]').forEach((b) => (b.onclick = () => openCheckIn(b.dataset.checkin)));
  app.querySelectorAll('[data-sim]').forEach(
    (b) =>
      (b.onclick = async () => {
        b.disabled = true;
        try {
          await api('POST', '/api/me/simulate', { scenario: b.dataset.sim });
        } catch (e) {
          toast(e.message);
        } finally {
          b.disabled = false;
        }
      }),
  );
  const newPlan = app.querySelector('[data-action="new-plan"]');
  if (newPlan) newPlan.onclick = () => (confirm('Replace your current plan with a new one?') ? ((state.plan = null), renderSetup()) : null);
  app.querySelectorAll('[data-mirror]').forEach((r) => (r.oninput = () => (r.nextElementSibling.value = r.value)));
  const on = (sel, fn) => app.querySelector(sel) && (app.querySelector(sel).onclick = fn);
  on('[data-action="unpair"]', async () => {
    if (!confirm('Unpair your iPhone? Apple Watch workouts will stop arriving until you sign in on the app again.')) return;
    await api('DELETE', '/api/me/device-token');
    state.me.devicePaired = false;
    render();
  });
  on('[data-action="resend-verify"]', async (e) => {
    e.target.disabled = true;
    try {
      await api('POST', '/api/me/verification-email');
      toast('Sent. Check your inbox.');
    } catch (err) {
      toast(err.message);
    }
  });
  on('[data-action="delete-account"]', () => {
    const f = app.querySelector('form[data-form="delete"]');
    f.hidden = false;
    f.querySelector('input').focus();
  });
  on('[data-action="push"]', () => togglePush().then(render, (e) => toast(e.message)));
  on('[data-action="logout"]', async () => {
    await api('POST', '/api/auth/logout');
    location.href = '/';
  });
  app.querySelectorAll('[data-disconnect]').forEach(
    (b) =>
      (b.onclick = async () => {
        const strava = b.dataset.disconnect === 'strava';
        if (!confirm(`Disconnect this account? New workouts from it will stop arriving.${strava ? ' Workouts we got from Strava will be deleted.' : ''}`)) return;
        await api('DELETE', `/api/me/connect/${b.dataset.disconnect}`);
        delete state.athlete.links[b.dataset.disconnect];
        render();
      }),
  );

  app.querySelectorAll('form[data-form]').forEach((f) => {
    f.onsubmit = async (e) => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(f));
      try {
        if (f.dataset.form === 'delete') {
          if (!confirm('Delete your account and all your data? This cannot be undone.')) return;
          await api('DELETE', '/api/me', { password: data.password });
          app.innerHTML = `<article class="card auth"><h2>Account deleted</h2><p>Your account and all your data are gone, and Garmin and Strava have been disconnected. We've emailed you a confirmation.</p></article>`;
          return;
        }
        if (f.dataset.form === 'plan') {
          await api('POST', '/api/me/plan', {
            ...data,
            daysPerWeek: Number(data.daysPerWeek),
            currentWeeklyMin: Number(data.currentWeeklyMin),
          });
          state.view = 'week';
          await refresh();
        } else {
          const patch = { name: data.name, timezone: data.timezone };
          if (data.maxHr) patch.maxHr = Number(data.maxHr);
          if (data.restingHr) patch.restingHr = Number(data.restingHr);
          state.athlete = await api('PATCH', '/api/me', patch);
          toast('Saved');
          render();
        }
      } catch (err) {
        toast(err.message);
      }
    };
  });
}

function listen() {
  const label = $('#live-label');
  const live = $('#live');
  live.hidden = false;
  const es = new EventSource('/api/me/events');
  es.onopen = () => {
    live.classList.add('on');
    label.textContent = 'Watching for workouts';
  };
  es.onerror = () => {
    live.classList.remove('on');
    label.textContent = 'Reconnecting…';
  };
  es.addEventListener('workout.finished', (e) => {
    const ev = JSON.parse(e.data);
    toast(`Workout finished: ${ev.title}. Time for a quick check-in.`);
    if (!state.pushOn && 'Notification' in window && Notification.permission === 'granted' && document.hidden) {
      const n = new Notification('Workout finished', { body: `${ev.title} — tap to check in`, tag: ev.checkInId, icon: '/icon.svg' });
      n.onclick = () => {
        window.focus();
        openCheckIn(ev.checkInId);
      };
    }
    refresh();
  });
  es.addEventListener('plan.updated', () => refresh());
  es.addEventListener('workout.removed', () => refresh());
}

// ---- Web Push --------------------------------------------------------------------------------

function pushStatus() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

const b64ToBytes = (b64) => {
  const s = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

async function currentSubscription() {
  if (pushStatus() === 'unsupported') return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

async function togglePush() {
  const existing = await currentSubscription();
  if (existing) {
    await api('DELETE', '/api/me/push-subscriptions', { endpoint: existing.endpoint });
    await existing.unsubscribe();
    state.pushOn = false;
    toast('Notifications turned off on this device');
    return;
  }
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications were not allowed');
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(state.me.vapidPublicKey) });
  await api('POST', '/api/me/push-subscriptions', sub.toJSON());
  state.pushOn = true;
  toast("Notifications on. We'll ping you when a workout finishes.");
}

// ---- Boot ----------------------------------------------------------------------------------

async function start() {
  const params = new URLSearchParams(location.search);
  if (params.get('reset')) {
    const token = params.get('reset');
    history.replaceState(null, '', '/'); // keep the token out of history
    return renderReset(token);
  }
  if (params.get('verify')) {
    const token = params.get('verify');
    history.replaceState(null, '', '/');
    try {
      await api('POST', '/api/auth/verify-email', { token });
      toast('Email confirmed. Thanks!');
    } catch (err) {
      toast(err.message, 7000);
    }
  }
  try {
    state.me = await api('GET', '/api/me');
  } catch (e) {
    if (e.status === 401) return renderAuth(new URLSearchParams(location.search).has('login') ? 'login' : 'signup');
    throw e;
  }
  state.athlete = state.me.athlete;
  state.simulator = state.me.simulator;
  state.pushOn = !!(await currentSubscription().catch(() => null));
  await refresh();
  if (!start.listening) {
    start.listening = true;
    listen();
  }

  if (params.get('connected')) {
    toast(`${params.get('connected') === 'garmin' ? 'Garmin' : 'Strava'} connected. New workouts will appear here automatically.`);
    state.view = 'settings';
    render();
  }
  if (params.get('connect_error')) {
    toast(params.get('connect_error'), 7000);
    state.view = 'settings';
    render();
  }
  if (params.get('checkin')) openCheckIn(params.get('checkin')).catch((e) => toast(e.message));
  if ([...params.keys()].length) history.replaceState(null, '', '/');
}

(async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  // The service worker asks us to open a check-in when a notification is tapped.
  navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data?.type === 'open-checkin') openCheckIn(e.data.checkInId).catch((err) => toast(err.message));
  });
  try {
    await start();
  } catch (e) {
    app.innerHTML = `<p class="error center">Could not reach the server: ${esc(e.message)}</p>`;
  }
})();
