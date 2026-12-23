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
