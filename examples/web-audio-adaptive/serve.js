'use strict';

const { createServer } = require('node:http');
const { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { createStudioRouter } = require('../../src/http-server');
const { DEFAULT_OUTPUT_DIR } = require('../../src/tools');

function packFile(argument) {
  if (argument) return path.resolve(argument);
  const generated = path.resolve(__dirname, '../godot-adaptive/generated');
  const currentFile = path.join(generated, 'current.txt');
  const manifestExists = () => {
    if (!existsSync(currentFile)) return false;
    const rel = readFileSync(currentFile, 'utf8').trim();
    return Boolean(rel) && existsSync(path.join(generated, rel));
  };
  if (!manifestExists()) {
    execFileSync(process.execPath, [path.resolve(__dirname, '../godot-adaptive/prepare-demo.js')], {
      stdio: 'inherit',
    });
  }
  const manifest = readFileSync(currentFile, 'utf8').trim();
  return path.join(generated, manifest);
}

function loadPackRoutes(manifestFile) {
  const manifestPath = realpathSync(manifestFile);
  const data = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const folder = path.dirname(manifestPath);
  const routes = new Map([['/pack/manifest.json', [manifestPath, 'application/json']]]);
  for (const segment of ['intro', 'loop', 'outro']) {
    const name = data.segments?.[segment]?.file;
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]*\.wav$/i.test(name)) {
      throw new Error('Invalid segment filename.');
    }
    const file = realpathSync(path.join(folder, name));
    if (path.relative(folder, file) !== name) throw new Error('Segment outside the manifest directory.');
    routes.set('/pack/' + name, [file, 'audio/wav']);
  }
  return routes;
}

function serve() {
  mkdirSync(DEFAULT_OUTPUT_DIR, { recursive: true });
  let packRoutes = loadPackRoutes(packFile(process.argv[2]));

  const staticRoutes = new Map([
    ['/', [path.join(__dirname, 'index.html'), 'text/html; charset=utf-8']],
    ['/player.mjs', [path.join(__dirname, 'player.mjs'), 'text/javascript; charset=utf-8']],
    ['/studio.mjs', [path.join(__dirname, 'studio.mjs'), 'text/javascript; charset=utf-8']],
  ]);

  const routeStudio = createStudioRouter({
    outputDir: DEFAULT_OUTPUT_DIR,
    onAdaptivePack: (manifestPath) => {
      packRoutes = loadPackRoutes(manifestPath);
    },
  });

  async function answer(request, response) {
    let url;
    try {
      url = new URL(request.url || '/', 'http://localhost');
    } catch {
      response.writeHead(400).end();
      return;
    }
    const handled = await routeStudio(request, response, url);
    if (handled) return;

    const file = staticRoutes.get(url.pathname) || packRoutes.get(url.pathname);
    if ((request.method !== 'GET' && request.method !== 'HEAD') || !file) {
      response.writeHead(404).end();
      return;
    }
    if (request.method === 'HEAD') {
      response.setHeader('Content-Type', file[1]);
      response.writeHead(200).end();
      return;
    }
    const input = createReadStream(file[0]);
    input.once('open', () => {
      response.setHeader('Content-Type', file[1]);
      response.setHeader('Cache-Control', 'no-cache');
      input.pipe(response);
    });
    input.once('error', () => response.destroy());
    response.once('close', () => input.destroy());
  }

  // Une requête en échec ne doit jamais arrêter le studio.
  const server = createServer((request, response) => {
    answer(request, response).catch((error) => {
      console.error(error.message);
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end();
    });
  });

  const port = Number(process.argv[3] ?? process.env.PORT ?? 3000);
  const host = '0.0.0.0';
  server.listen(port, host, () => {
    console.log('SoundMCP Studio & HTTP MCP on http://' + host + ':' + server.address().port + '/');
    console.log('Streamable HTTP MCP endpoint: /mcp');
  });
}

try {
  serve();
} catch (error) {
  console.error(error.message);
  console.error('Pass the path of a SoundMCP adaptive manifest, or run node examples/godot-adaptive/prepare-demo.js first.');
  process.exitCode = 1;
}
