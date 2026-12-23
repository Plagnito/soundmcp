import { AdaptiveMusicPlayer, loadAdaptivePack } from './player.mjs';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function setStatus(id, text, kind = '') {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.className = `status ${kind}`.trim();
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function intOrUndef(val) {
  const s = String(val ?? '').trim();
  if (!s) return undefined;
  const n = Number(s);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/* ---------------- Tabs ---------------- */
for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    const target = tab.dataset.tab;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${target}`));
    if (target === 'library') {
      loadOutputs();
      loadMcpInfo();
    }
  });
}

/* ---------------- Catalog ---------------- */
function fillSelect(sel, items, getLabel) {
  const el = $(sel);
  el.innerHTML = '';
  for (const item of items || []) {
    const opt = document.createElement('option');
    opt.value = item.id;
    opt.textContent = getLabel(item);
    el.appendChild(opt);
  }
}

async function loadCatalog() {
  try {
    const data = await api('/api/catalog');
    fillSelect('#style-select', data.music?.items, (i) => `${i.id} — ${i.label || i.desc || ''}`);
    fillSelect('#sfx-kind', data.sfx?.items, (i) => `${i.id}${i.desc ? ` — ${i.desc}` : ''}`);
    fillSelect('#amb-kind', data.ambiences?.items, (i) => `${i.id}${i.desc ? ` — ${i.desc}` : ''}`);
    fillSelect('#inst-select', data.sounds?.items, (i) => `${i.id}${i.label ? ` — ${i.label}` : ''}`);
    if ([...$('#inst-select').options].some((o) => o.value === 'tape-keys')) $('#inst-select').value = 'tape-keys';
  } catch (err) {
    setStatus('#draft-status', `Catalogue : ${err.message}`, 'error');
  }
}

/* ---------------- Composer: Draft ---------------- */
$('#btn-draft').addEventListener('click', async () => {
  const btn = $('#btn-draft');
  btn.disabled = true;
  setStatus('#draft-status', 'Composition en cours…');
  $('#draft-results').innerHTML = '';
  try {
    const data = await api('/api/music/draft', {
      method: 'POST',
      body: JSON.stringify({
        brief: $('#draft-brief').value,
        variants: Number($('#draft-variants').value),
        palette: $('#draft-palette').value,
        phrasing: $('#draft-phrasing').value,
        seed: intOrUndef($('#draft-seed').value),
      }),
    });
    const candidates = data.candidates || [];
    setStatus('#draft-status', `${candidates.length} esquisse(s) prête(s).`, 'ok');
    $('#draft-results').innerHTML = candidates.map((c) => {
      const m = c.metrics || {};
      const stats = [
        c.tempo ? `${c.tempo} BPM` : '',
        c.key || '',
        m.lufs != null ? `${m.lufs} LUFS` : '',
        m.peakDbfs != null ? `peak ${m.peakDbfs} dB` : '',
        c.seed != null ? `seed ${c.seed}` : '',
      ].filter(Boolean).join(' · ');
      return `
        <div class="item">
          <div class="item-head">
            <span class="item-title">Esquisse ${esc(c.id)} — ${esc(c.style || c.title || '')}</span>
            <span class="metrics">${esc(stats)}</span>
          </div>
          ${c.preview_url ? `<audio controls preload="metadata" src="${esc(c.preview_url)}"></audio>` : ''}
          <div class="actions">
            ${c.project_path ? `<button class="btn" data-inspect="${esc(c.project_path)}">Partition</button>` : ''}
            ${c.project_path ? `<button class="btn" data-analyze="${esc(c.project_path)}">Analyser</button>` : ''}
            ${c.project_path ? `<button class="btn" data-adaptive="${esc(c.project_path)}">Envoyer au lecteur adaptatif</button>` : ''}
            ${c.preview_url ? `<a class="dl" href="${esc(c.preview_url)}" download>WAV</a>` : ''}
          </div>
        </div>
      `;
    }).join('');
    bindProjectActions();
  } catch (err) {
    setStatus('#draft-status', err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

function bindProjectActions() {
  for (const btn of document.querySelectorAll('[data-inspect]')) {
    btn.addEventListener('click', () => inspectProject(btn.dataset.inspect));
  }
  for (const btn of document.querySelectorAll('[data-analyze]')) {
    btn.addEventListener('click', () => analyzeProject(btn.dataset.analyze));
  }
  for (const btn of document.querySelectorAll('[data-adaptive]')) {
    btn.addEventListener('click', () => sendToAdaptive(btn.dataset.adaptive, btn));
  }
}

async function inspectProject(projectPath) {
  const card = $('#inspector-card');
  card.style.display = 'block';
  $('#inspector-path').textContent = projectPath.split('/').pop();
  $('#inspector-content').innerHTML = '<p class="status">Lecture de la partition…</p>';
  try {
    const data = await api(`/api/score?project_path=${encodeURIComponent(projectPath)}&start_bar=1&bars=8`);
    const bars = data.bars || [];
    $('#inspector-content').innerHTML = bars.map((b) => `
      <div class="score-bar">
        <strong>Mesure ${b.bar}</strong> · ${esc(b.section || '')} · Accord : <strong>${esc(b.chord || '—')}</strong>
        ${b.notes?.length ? `<div class="metrics">${b.notes.slice(0, 12).map((n) => `${n.part}:${n.pitch}`).join('  ')}</div>` : ''}
      </div>
    `).join('') || '<p class="empty">Aucune mesure retournée.</p>';
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    $('#inspector-content').innerHTML = `<p class="status error">${esc(err.message)}</p>`;
  }
}

async function analyzeProject(projectPath) {
  const card = $('#inspector-card');
  card.style.display = 'block';
  $('#inspector-path').textContent = projectPath.split('/').pop();
  $('#inspector-content').innerHTML = '<p class="status">Analyse audio en cours…</p>';
  try {
    const data = await api('/api/music/analyze', {
      method: 'POST',
      body: JSON.stringify({ project_path: projectPath }),
    });
    $('#inspector-content').innerHTML = `<pre class="code">${esc(JSON.stringify(data, null, 2))}</pre>`;
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    $('#inspector-content').innerHTML = `<p class="status error">${esc(err.message)}</p>`;
  }
}

async function sendToAdaptive(projectPath, btn) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Export adaptatif…';
  try {
    await api('/api/adaptive/prepare', {
      method: 'POST',
      body: JSON.stringify({ project_path: projectPath, start_bar: 2, bars: 2 }),
    });
    packLoaded = false;
    if (player) {
      player.dispose();
      player = null;
    }
    document.querySelector('[data-tab="adaptive"]').click();
    setStatus('#status', 'Nouveau pack adaptatif prêt ! Clique sur Play.', 'ok');
  } catch (err) {
    setStatus('#draft-status', `Adaptatif : ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

/* ---------------- Composer: Style ---------------- */
$('#btn-style').addEventListener('click', async () => {
  const btn = $('#btn-style');
  btn.disabled = true;
  setStatus('#style-status', 'Rendu en cours…');
  $('#style-results').innerHTML = '';
  try {
    const data = await api('/api/music/create', {
      method: 'POST',
      body: JSON.stringify({
        style: $('#style-select').value,
        duration_seconds: Number($('#style-dur').value),
        tempo: $('#style-tempo').value,
        key: $('#style-key').value.trim() || undefined,
        seed: intOrUndef($('#style-seed').value),
        loop: $('#style-loop').checked,
        palette: $('#style-synth').checked ? 'synth' : 'studio',
        format: 'both',
      }),
    });
    setStatus('#style-status', 'Export terminé.', 'ok');
    const meta = data.meta || {};
    $('#style-results').innerHTML = `
      <div class="item">
        <div class="item-head">
          <span class="item-title">${esc(meta.title || meta.style || 'Morceau')}</span>
          <span class="metrics">${esc([meta.tempo && `${meta.tempo} BPM`, meta.key, meta.loop && 'RIFF smpl loop'].filter(Boolean).join(' · '))}</span>
        </div>
        ${data.wav_url ? `<audio controls preload="metadata" src="${esc(data.wav_url)}"></audio>` : ''}
        <div class="actions">
          ${data.wav_url ? `<a class="dl" href="${esc(data.wav_url)}" download>WAV</a>` : ''}
          ${data.midi_url ? `<a class="dl" href="${esc(data.midi_url)}" download>MIDI</a>` : ''}
          ${data.project_path ? `<button class="btn" data-inspect="${esc(data.project_path)}">Partition</button>` : ''}
          ${data.project_path ? `<button class="btn" data-adaptive="${esc(data.project_path)}">Adaptatif</button>` : ''}
        </div>
      </div>
    `;
    bindProjectActions();
  } catch (err) {
    setStatus('#style-status', err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

/* ---------------- SFX ---------------- */
$('#btn-sfx').addEventListener('click', async () => {
  const btn = $('#btn-sfx');
  btn.disabled = true;
  setStatus('#sfx-status', 'Génération…');
  $('#sfx-results').innerHTML = '';
  try {
    const data = await api('/api/sfx', {
      method: 'POST',
      body: JSON.stringify({
        kind: $('#sfx-kind').value,
        count: Number($('#sfx-count').value),
        pitch_spread: Number($('#sfx-pitch-spread').value),
        attack_spread_ms: Number($('#sfx-attack-spread').value),
        seed: intOrUndef($('#sfx-seed').value),
      }),
    });
    const takes = data.variants?.length ? data.variants : [{ url: data.url, seed: data.seed, pitch_semitones: 0, attack_ms: 0 }];
    setStatus('#sfx-status', `${takes.length} prise(s) générée(s).`, 'ok');
    $('#sfx-results').innerHTML = takes.map((v, i) => `
      <div class="item">
        <div class="item-head">
          <span class="item-title">${esc(data.kind)} #${i + 1}</span>
          <span class="metrics">${esc([v.seed != null && `seed ${v.seed}`, v.pitch_semitones != null && `${v.pitch_semitones} st`, v.attack_ms != null && `${v.attack_ms} ms`].filter(Boolean).join(' · '))}</span>
        </div>
        ${v.url ? `<audio controls preload="metadata" src="${esc(v.url)}"></audio>` : ''}
        ${v.url ? `<div class="actions"><a class="dl" href="${esc(v.url)}" download>WAV</a></div>` : ''}
      </div>
    `).join('');
  } catch (err) {
    setStatus('#sfx-status', err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

/* ---------------- Ambience ---------------- */
$('#btn-amb').addEventListener('click', async () => {
  const btn = $('#btn-amb');
  btn.disabled = true;
  setStatus('#amb-status', 'Rendu de la boucle…');
  $('#amb-results').innerHTML = '';
  try {
    const data = await api('/api/ambience', {
      method: 'POST',
      body: JSON.stringify({
        kind: $('#amb-kind').value,
        duration_seconds: Number($('#amb-dur').value),
        seed: intOrUndef($('#amb-seed').value),
      }),
    });
    setStatus('#amb-status', `Boucle de ${data.durationSeconds} s prête (RIFF smpl).`, 'ok');
    $('#amb-results').innerHTML = `
      <div class="item">
        <div class="item-head">
          <span class="item-title">${esc(data.kind)}</span>
          <span class="metrics">${esc(`${data.durationSeconds} s · loop`)}</span>
        </div>
        ${data.url ? `<audio controls loop preload="metadata" src="${esc(data.url)}"></audio>` : ''}
        ${data.url ? `<div class="actions"><a class="dl" href="${esc(data.url)}" download>WAV</a></div>` : ''}
      </div>
    `;
  } catch (err) {
    setStatus('#amb-status', err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

/* ---------------- Synth Lab ---------------- */
$('#btn-design').addEventListener('click', async () => {
  const btn = $('#btn-design');
  btn.disabled = true;
  setStatus('#design-status', 'Synthèse du patch…');
  $('#design-results').innerHTML = '';
  try {
    const data = await api('/api/sound/design', {
      method: 'POST',
      body: JSON.stringify({
        brief: $('#patch-brief').value,
        note: $('#patch-note').value.trim() || 'C4',
        seed: intOrUndef($('#patch-seed').value),
      }),
    });
    setStatus('#design-status', 'Patch créé.', 'ok');
    $('#design-results').innerHTML = `
      <div class="item">
        <div class="item-head">
          <span class="item-title">${esc(data.title || data.patch_id || 'Patch')}</span>
          <span class="metrics">${esc(data.engine || '')}</span>
        </div>
        ${data.preview_url ? `<audio controls preload="metadata" src="${esc(data.preview_url)}"></audio>` : ''}
        <div class="actions">
          ${data.patch_path ? `<button class="btn" id="btn-vary-patch">Créer 3 variantes</button>` : ''}
          ${data.preview_url ? `<a class="dl" href="${esc(data.preview_url)}" download>WAV</a>` : ''}
        </div>
        <div class="results" id="vary-results"></div>
      </div>
    `;
    const varyBtn = $('#btn-vary-patch');
    if (varyBtn) {
      varyBtn.addEventListener('click', async () => {
        varyBtn.disabled = true;
        try {
          const varied = await api('/api/sound/vary', {
            method: 'POST',
            body: JSON.stringify({ patch_path: data.patch_path, directions: ['darker', 'brighter', 'shorter'], amount: 0.7 }),
          });
          $('#vary-results').innerHTML = (varied.sounds || []).map((s) => `
            <div class="item">
              <div class="item-head"><span class="item-title">${esc(s.direction || s.label)}</span></div>
              ${s.preview_url ? `<audio controls preload="metadata" src="${esc(s.preview_url)}"></audio>` : ''}
            </div>
          `).join('');
        } catch (err) {
          setStatus('#design-status', err.message, 'error');
        } finally {
          varyBtn.disabled = false;
        }
      });
    }
  } catch (err) {
    setStatus('#design-status', err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

$('#btn-play-inst').addEventListener('click', async () => {
  const btn = $('#btn-play-inst');
  btn.disabled = true;
  setStatus('#inst-status', 'Rendu de la phrase…');
  $('#inst-results').innerHTML = '';
  try {
    const data = await api('/api/sound/play', {
      method: 'POST',
      body: JSON.stringify({ instrument: $('#inst-select').value }),
    });
    setStatus('#inst-status', 'Prêt.', 'ok');
    $('#inst-results').innerHTML = `
      <div class="item">
        <div class="item-head"><span class="item-title">${esc(data.sound || $('#inst-select').value)}</span></div>
        ${data.url ? `<audio controls autoplay preload="metadata" src="${esc(data.url)}"></audio>` : ''}
      </div>
    `;
  } catch (err) {
    setStatus('#inst-status', err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

/* ---------------- Library & MCP ---------------- */
async function loadOutputs() {
  const box = $('#outputs-container');
  try {
    const data = await api('/api/outputs?limit=30');
    if (!data.files?.length) {
      box.innerHTML = '<p class="empty">Aucun rendu pour le moment. Crée un morceau ou un effet pour le voir ici.</p>';
      return;
    }
    box.innerHTML = `
      <table class="list-table">
        <thead><tr><th>Fichier</th><th>Outil</th><th>Type</th><th>Action</th></tr></thead>
        <tbody>
          ${data.files.map((f) => `
            <tr>
              <td class="mono">${esc(f.name)}</td>
              <td>${esc(f.tool)}</td>
              <td class="mono">${esc(f.file_type || '')}</td>
              <td>
                <a class="dl" href="${esc(f.url)}" ${f.file_type === 'wav' ? 'target="_blank"' : 'download'}>Ouvrir</a>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  } catch (err) {
    box.innerHTML = `<p class="status error">${esc(err.message)}</p>`;
  }
}

$('#btn-refresh-outputs').addEventListener('click', loadOutputs);

async function loadMcpInfo() {
  const showConfig = (headers) => {
    $('#mcp-config').textContent = JSON.stringify({
      mcpServers: { soundmcp: { url: `${location.origin}/mcp`, transport: 'streamable-http', ...headers } },
    }, null, 2);
  };
  showConfig();
  try {
    const info = await api('/api/mcp/info');
    if (info.auth_required) showConfig({ headers: { Authorization: 'Bearer <SOUNDMCP_HTTP_TOKEN>' } });
    $('#version-label').textContent = `v${info.version} · HTTP MCP`;
    $('#mcp-prompts').innerHTML = (info.prompts || []).map((p) => `
      <div class="item">
        <div class="item-title mono">${esc(p.name)}</div>
        <div class="metrics">${esc(p.description)}</div>
      </div>
    `).join('');
    $('#mcp-tools').textContent = (info.tools || []).map((t) => `${t.name} (${t.title || ''})`).join(' · ');
  } catch {
    // Ignore transient load error.
  }
}

/* ---------------- Adaptive Player (original engine preserved) ---------------- */
const status = $('#status');
const playBtn = $('#play');
const exitBtn = $('#exit');
const stopBtn = $('#stop');
const volume = $('#volume');
const segIntro = $('#seg-intro');
const segLoop = $('#seg-loop');
const segOutro = $('#seg-outro');
let context;
let player;
let update;
let packLoaded = false;

function refreshAdaptive() {
  const session = player?.session;
  playBtn.disabled = Boolean(session);
  exitBtn.disabled = !session || Boolean(session.outro);
  stopBtn.disabled = !session;
  segIntro.className = 'seg';
  segLoop.className = 'seg';
  segOutro.className = 'seg';
  if (!session) {
    status.textContent = 'Lecture terminée.';
    return;
  }
  const now = context.currentTime;
  if (now < session.loopAt) {
    segIntro.classList.add('active');
    status.textContent = 'Introduction en cours';
  } else if (now >= session.exitAt) {
    segOutro.classList.add('active');
    status.textContent = 'Sortie en cours';
  } else if (session.outro) {
    segLoop.classList.add('active');
    segOutro.classList.add('queued');
    status.textContent = 'Sortie programmée à la prochaine fin de boucle';
  } else {
    segLoop.classList.add('active');
    status.textContent = 'Boucle active';
  }
  update = requestAnimationFrame(refreshAdaptive);
}

playBtn.addEventListener('click', async () => {
  playBtn.disabled = true;
  status.textContent = 'Chargement de l’intro, de la boucle et de la sortie…';
  try {
    context ??= new AudioContext({ sampleRate: 48000 });
    await context.resume();
    if (!player || !packLoaded) {
      player = new AdaptiveMusicPlayer(context, await loadAdaptivePack(context, '/pack/manifest.json'));
      packLoaded = true;
    }
    player.setVolume(volume.valueAsNumber);
    player.play();
    refreshAdaptive();
  } catch (error) {
    playBtn.disabled = false;
    status.textContent = error.message;
  }
});
exitBtn.addEventListener('click', () => player?.exitAfterLoop());
stopBtn.addEventListener('click', () => {
  cancelAnimationFrame(update);
  player?.stop();
  refreshAdaptive();
});
volume.addEventListener('input', () => player?.setVolume(volume.valueAsNumber));

loadCatalog();
loadMcpInfo();
