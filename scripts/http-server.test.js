'use strict';

// Le studio web, lancé comme le lance une personne : un processus, un port, de vraies requêtes.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const SERVE = path.join(__dirname, '../examples/web-audio-adaptive/serve.js');
const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'soundmcp-http-')));
const output = path.join(temporary, 'output');
const outside = path.join(temporary, 'outside');
const pack = path.join(temporary, 'pack');
const running = new Set();

for (const folder of [output, outside, pack]) fs.mkdirSync(folder);
for (const name of ['intro', 'loop', 'outro']) fs.writeFileSync(path.join(pack, `${name}.wav`), 'RIFF');
fs.writeFileSync(path.join(pack, 'manifest.json'), JSON.stringify({
  segments: Object.fromEntries(['intro', 'loop', 'outro'].map((name) => [name, { file: `${name}.wav` }])),
}));

after(() => {
  for (const child of running) child.kill();
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5 });
});

/** Démarre le studio. Rend { port, banner } ou { code, log } s'il refuse de démarrer. */
function start(env = {}) {
  const clean = { ...process.env };
  for (const name of ['PORT', 'SOUNDMCP_TOOLSET', 'SOUNDMCP_HTTP_HOST', 'SOUNDMCP_HTTP_TOKEN', 'SOUNDMCP_HTTP_ALLOWED_HOSTS']) delete clean[name];
  const child = spawn(process.execPath, [SERVE, path.join(pack, 'manifest.json'), '0'],
    { env: { ...clean, SOUNDMCP_OUTPUT_DIR: output, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  running.add(child);
  return new Promise((resolve, reject) => {
    let log = '';
    const read = (chunk) => {
      log += chunk;
      const port = /http:\/\/\S+:(\d+)\//.exec(log)?.[1];
      if (port) resolve({ port: Number(port), banner: log, stop: () => child.kill() });
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('error', reject);
    child.once('close', (code) => { running.delete(child); resolve({ code, log }); });
  });
}

function request(port, target, { method = 'GET', headers = {}, body, host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: target, method, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.setTimeout(60_000, () => req.destroy(new Error('délai dépassé')));
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** Requête écrite à la main : `http.request` refuserait certaines cibles. */
function raw(port, text) {
  return new Promise((resolve) => {
    let answer = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.end(text));
    socket.on('data', (chunk) => { answer += chunk; });
    socket.on('error', () => {});
    socket.on('close', () => resolve(answer));
  });
}

test('une adresse mal formée reçoit 400 et le studio répond encore', async () => {
  const studio = await start();
  for (const target of ['//', 'http://[', '//:80']) {
    assert.match(await raw(studio.port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${studio.port}\r\nConnection: close\r\n\r\n`),
      /^HTTP\/1\.1 400 /, target);
  }
  assert.equal((await request(studio.port, '/')).status, 200);
  studio.stop();
});

const lanAddress = Object.values(os.networkInterfaces()).flat()
  .find((item) => item && item.family === 'IPv4' && !item.internal)?.address;

/** Vrai si une connexion TCP s'ouvre à cette adresse. */
function reachable(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 3000 });
    const end = (value) => { socket.destroy(); resolve(value); };
    socket.on('connect', () => end(true));
    socket.on('error', () => end(false));
    socket.on('timeout', () => end(false));
  });
}

const rpc = (method, params) => ({ jsonrpc: '2.0', id: 1, method, params });
const json = { 'Content-Type': 'application/json' };

test('sans réglage, le studio n’écoute que cette machine', async (t) => {
  const studio = await start();
  assert.match(studio.banner, /http:\/\/127\.0\.0\.1:/);
  if (lanAddress) assert.equal(await reachable(lanAddress, studio.port), false, 'joignable depuis le réseau');
  else t.diagnostic('aucune interface réseau : écoute externe non essayée');
  studio.stop();
});

test('un autre site ou un nom détourné reçoit 403', async () => {
  const studio = await start();
  const own = `127.0.0.1:${studio.port}`;
  const call = (headers) => request(studio.port, '/mcp', { method: 'POST', headers: { ...json, ...headers }, body: rpc('ping') });
  for (const headers of [
    { Origin: 'https://evil.example' }, { Origin: 'null' }, { Origin: 'http://127.0.0.1:1' },
    { Host: 'evil.example' }, { Host: `evil.example:${studio.port}`, Origin: `http://evil.example:${studio.port}` },
    { Host: '127.0.0.1.evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' },
  ]) assert.equal((await call(headers)).status, 403, JSON.stringify(headers));
  assert.equal((await request(studio.port, '/', { headers: { Host: 'evil.example' } })).status, 403);
  assert.equal((await request(studio.port, '/api/outputs', { headers: { Host: 'evil.example' } })).status, 403);

  for (const headers of [
    {}, { Origin: `http://${own}`, 'Sec-Fetch-Site': 'same-origin' },
    { Host: `localhost:${studio.port}`, Origin: `http://localhost:${studio.port}` }, { Host: `[::1]:${studio.port}` },
  ]) assert.equal((await call(headers)).status, 200, JSON.stringify(headers));
  // Ouvrir la page depuis un lien posé ailleurs reste possible.
  assert.equal((await request(studio.port, '/', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 200);
  studio.stop();
});

test('les chemins venus du réseau restent dans le dossier de sortie', async () => {
  const studio = await start();
  const mcp = async (method, params) => JSON.parse((await request(studio.port, '/mcp', { method: 'POST', headers: json, body: rpc(method, params) })).text);
  const tool = (name, args) => mcp('tools/call', { name, arguments: args });
  const refused = (reply, label) => assert.equal(
    (reply.result?._meta?.['soundmcp/error'] ?? reply.error?.data)?.code, 'PATH_OUTSIDE_OUTPUT', `${label} : ${JSON.stringify(reply).slice(0, 300)}`);

  const inside = await tool('create_sfx', { kind: 'coin', seed: 1, output_dir: path.join(output, 'jeu') });
  assert.equal(inside.result.isError, undefined);
  assert.ok(fs.existsSync(inside.result.structuredContent.path));

  const secret = path.join(outside, 'secret.json');
  fs.writeFileSync(secret, '{}');
  const link = path.join(output, 'lien');
  fs.symlinkSync(outside, link, 'junction');
  for (const folder of [outside, path.join(output, '..', 'outside'), '../outside', link, path.join(link, 'neuf'),
    ...(process.platform === 'win32' ? ['\\\\serveur.invalid\\partage'] : [])]) {
    refused(await tool('create_sfx', { kind: 'coin', output_dir: folder }), folder);
  }
  assert.deepEqual(fs.readdirSync(outside), ['secret.json']);

  refused(await tool('inspect_score', { project_path: secret }), 'project_path');
  refused(await tool('analyze_music', { wav_path: secret }), 'wav_path');
  refused(await tool('create_music', { style: 'lofi', patch_paths: [secret] }), 'patch_paths');
  refused(await tool('create_music', { style: 'lofi', profile_path: secret }), 'profile_path');
  refused(await tool('draft_music', { brief: 'calme', midi_motif: { path: secret } }), 'midi_motif.path');
  refused(await tool('draft_music', { brief: 'calme', source_excerpt: { project_path: secret, region: { start_bar: 1, bars: 1 } } }), 'source_excerpt');
  refused(await tool('compare_sounds', { sounds: [{ patch_path: secret }, { instrument: 'tape-keys' }] }), 'sounds[].patch_path');
  refused(await tool('manage_outputs', { action: 'list', output_dir: outside }), 'manage_outputs');
  refused(await mcp('resources/read', { uri: `soundmcp://outputs/x?directory=${encodeURIComponent(outside)}` }), 'resources/read');

  const api = await request(studio.port, `/api/score?project_path=${encodeURIComponent(path.join(link, 'secret.json'))}`);
  assert.equal(JSON.parse(api.text).code, 'PATH_OUTSIDE_OUTPUT', api.text);
  studio.stop();
});

test('tout champ de chemin des outils est reconnu par le confinement', () => {
  const { isPathField } = require('../src/http-guard');
  const { STUDIO_TOOLS } = require('../src/studio-tool-contracts');
  const { TOOLS } = require('../src/tools');
  const { selectToolset } = require('../src/toolsets');
  const names = new Set();
  const walk = (schema) => {
    if (!schema || typeof schema !== 'object') return;
    for (const [name, value] of Object.entries(schema.properties ?? {})) {
      if (/path|dir$|directory|folder|file/i.test(name) && !/^(?:source_)?file_(?:id|type)$|^profile$/.test(name)) names.add(name);
      walk(value);
    }
    for (const value of [schema.items, ...(schema.oneOf ?? []), ...(schema.anyOf ?? []), ...(schema.allOf ?? [])]) walk(value);
  };
  for (const tool of [...TOOLS, ...selectToolset('studio', STUDIO_TOOLS)]) walk(tool.inputSchema);
  assert.ok(names.size >= 10, [...names].join());
  assert.deepEqual([...names].filter((name) => !isPathField(name)), []);
});

test('par stdio, l’utilisateur local garde ses chemins libres', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '../src/index.js')],
    { env: { ...process.env, SOUNDMCP_OUTPUT_DIR: output }, stdio: ['pipe', 'pipe', 'ignore'] });
  let text = '';
  child.stdout.on('data', (chunk) => { text += chunk; });
  child.stdin.end(`${JSON.stringify(rpc('tools/call', { name: 'create_sfx', arguments: { kind: 'coin', output_dir: path.join(temporary, 'libre') } }))}\n`);
  await new Promise((resolve) => child.once('close', resolve));
  assert.ok(fs.existsSync(JSON.parse(text).result.structuredContent.path));
});

test('ouvrir au réseau exige un jeton, demandé à chaque requête', async (t) => {
  for (const token of [undefined, 'trop-court']) {
    const refused = await start({ SOUNDMCP_HTTP_HOST: '0.0.0.0', ...(token && { SOUNDMCP_HTTP_TOKEN: token }) });
    if (refused.stop) refused.stop();
    assert.equal(refused.code, 1, refused.log ?? refused.banner);
    assert.match(refused.log, /SOUNDMCP_HTTP_TOKEN/);
  }
  const token = 'jeton-de-test-0123456789';
  const studio = await start({ SOUNDMCP_HTTP_HOST: '0.0.0.0', SOUNDMCP_HTTP_TOKEN: token, SOUNDMCP_HTTP_ALLOWED_HOSTS: 'studio.example' });
  const status = async (headers, options) => (await request(studio.port, '/api/outputs', { headers, ...options })).status;
  const bearer = { Authorization: `Bearer ${token}` };
  assert.ok(!studio.banner.includes(token), 'le jeton ne doit pas être écrit au journal');
  assert.equal(await status({}), 401);
  assert.equal(await status({ Authorization: 'Bearer jeton-de-test-0123456788' }), 401);
  assert.equal(await status(bearer), 200);
  assert.equal(await status({ Authorization: `Basic ${Buffer.from(`studio:${token}`).toString('base64')}` }), 200);
  assert.equal(await status({ ...bearer, Host: 'studio.example', Origin: 'https://studio.example' }), 200);
  assert.equal(await status({ ...bearer, Host: 'evil.example' }), 403);
  assert.equal(await status({ ...bearer, Origin: 'https://evil.example' }), 403);
  const page = await request(studio.port, '/');
  assert.equal(page.status, 401);
  assert.match(page.headers['www-authenticate'], /^Basic /);
  if (lanAddress) {
    assert.equal(await status({}, { host: lanAddress }), 401);
    assert.equal(await status(bearer, { host: lanAddress }), 200);
  } else t.diagnostic('aucune interface réseau : accès externe non essayé');
  studio.stop();
});

/** Tous les fichiers sous un dossier, sans suivre les liens. */
function tree(folder) {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(folder, entry.name);
    return entry.isDirectory() ? [file, ...tree(file)] : [file];
  });
}

test('titres, seeds et identifiants de fichier ne font pas sortir du dossier de sortie', async (t) => {
  // Le dossier de sortie est à part, pour voir tout ce qui apparaît autour de lui.
  const base = path.join(temporary, 'noms');
  const own = path.join(base, 'sortie');
  const elsewhere = path.join(base, 'ailleurs');
  for (const folder of [own, elsewhere]) fs.mkdirSync(folder, { recursive: true });
  const studio = await start({ SOUNDMCP_OUTPUT_DIR: own });
  const call = async (name, args) => JSON.parse((await request(studio.port, '/mcp',
    { method: 'POST', headers: json, body: rpc('tools/call', { name, arguments: args }) })).text).result;
  const around = () => fs.readdirSync(base).sort().join();
  const music = { style: 'lofi', duration_seconds: 5, format: 'both', palette: 'synth', seed: 1 };
  const nasty = ['../evasion', '..\\..\\evasion', path.join(elsewhere, 'evasion'), 'C:evasion', 'C:\\evasion', '\\\\serveur.invalid\\p\\x',
    'NUL', 'con', 'COM1.wav', 'a:flux', '..', '.', 'x\0y'];

  for (const title of nasty) {
    const made = await call('create_music', { ...music, title });
    assert.equal(made.isError, undefined, `${title} : ${made.content[0].text}`);
    for (const file of made.structuredContent.files) {
      assert.equal(path.dirname(file.path), own, title);
      assert.ok(fs.statSync(file.path).isFile() && fs.statSync(file.path).size === file.bytes, `${title} : ${file.path}`);
    }
  }
  const sound = await call('design_sound', { brief: 'cloche', title: '../../evasion', duration_seconds: 1 });
  for (const file of [sound.structuredContent.patch_path, sound.structuredContent.preview_path]) assert.ok(file.startsWith(own + path.sep), file);
  for (const seed of ['../evasion', '1/../../evasion']) {
    assert.equal((await call('create_music', { ...music, seed })).isError, true);
    assert.equal((await call('create_sfx', { kind: 'coin', seed })).isError, true);
  }
  for (const kind of ['../evasion', '__proto__']) assert.equal((await call('create_sfx', { kind })).isError, true);
  assert.equal(around(), 'ailleurs,sortie');
  assert.deepEqual(tree(elsewhere), []);

  // file_id : un vrai enregistrement posé dehors ne doit être atteint par aucune écriture de l'identifiant.
  const uuid = '11111111-1111-4111-8111-111111111111';
  const secret = path.join(elsewhere, 'secret.wav');
  fs.writeFileSync(secret, 'contenu secret');
  const stat = fs.statSync(secret, { bigint: true });
  const record = (relative) => JSON.stringify({ tool: 'create_sfx', created_at: '2026-01-01T00:00:00Z', render_settings: { kind: 'coin', seed: 1 },
    entries: [{ relative, fingerprint: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}` }] });
  fs.writeFileSync(path.join(elsewhere, `${uuid}.json`), record('secret.wav'));
  const ids = [`../../ailleurs/${uuid}:0`, `..\\..\\ailleurs\\${uuid}:0`, `${path.join(elsewhere, uuid)}:0`, `C:${uuid}:0`, `${uuid}:../0`, `${uuid}:0`, 'NUL:0', 'con'];
  const refused = async (label) => {
    for (const id of ids) {
      for (const reply of [await call('create_sfx', { source_file_id: id }), await call('manage_outputs', { action: 'archive', file_id: id }),
        await call('manage_outputs', { action: 'get', file_id: id })]) assert.equal(reply.isError, true, `${label} ${id}`);
      const file = await request(studio.port, `/api/file?id=${encodeURIComponent(id)}`);
      assert.equal(file.status, 400, `${label} ${id}`);
      assert.ok(!file.text.includes('contenu secret'));
    }
  };
  await refused('sans enregistrement');
  // Même un enregistrement interne falsifié ne désigne rien dehors, ni par « .. » ni par un lien.
  fs.symlinkSync(elsewhere, path.join(own, 'lien'), 'junction');
  for (const relative of ['../ailleurs/secret.wav', secret, 'lien/secret.wav']) {
    fs.writeFileSync(path.join(own, '.soundmcp-outputs', `${uuid}.json`), record(relative));
    const file = await request(studio.port, `/api/file?id=${encodeURIComponent(`${uuid}:0`)}`);
    assert.equal(file.status, 400, relative);
    assert.ok(!file.text.includes('contenu secret'), relative);
    assert.equal((await call('manage_outputs', { action: 'archive', file_id: `${uuid}:0` })).isError, true, relative);
  }
  fs.unlinkSync(path.join(own, '.soundmcp-outputs', `${uuid}.json`));
  assert.equal(fs.readFileSync(secret, 'utf8'), 'contenu secret');

  // Le nom d'une sortie est prévisible : un lien déjà présent sous ce nom ne doit pas être suivi.
  const before = tree(elsewhere).join();
  fs.symlinkSync(elsewhere, path.join(own, 'piege-stems'), 'junction');
  const stems = await call('create_music', { ...music, format: 'wav', stems: true, title: 'piege' });
  assert.equal(tree(elsewhere).join(), before, 'pupitres écrits à travers un lien');
  assert.equal(stems.isError, true);
  let files = false;
  try {
    for (const name of ['piege2.mid', 'piege2-editions.json']) fs.symlinkSync(secret, path.join(own, name), 'file');
    files = true;
  } catch (error) { t.diagnostic(`liens de fichier non essayés (${error.code})`); }
  if (files) {
    await call('create_music', { ...music, title: 'piege2', editions: ['calm'] });
    assert.equal(fs.readFileSync(secret, 'utf8'), 'contenu secret', 'écriture à travers un lien de fichier');
  }
  studio.stop();
});
