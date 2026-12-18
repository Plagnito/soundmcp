'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createMcpHandler, VERSION } = require('./index');
const { callTool, DEFAULT_OUTPUT_DIR } = require('./tools');
const { manageOutputs, openRegisteredOutput } = require('./output-library');
const { listPrompts, listRecentResources } = require('./mcp-workflows');
const { errorDetails } = require('./tool-errors');

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MIME_TYPES = {
  '.wav': 'audio/wav',
  '.mid': 'audio/midi',
  '.midi': 'audio/midi',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function buildFileIndex(outputDir) {
  const byPath = new Map();
  try {
    const listing = manageOutputs(outputDir, { action: 'list', state: 'active', limit: 100 });
    for (const file of listing.files) {
      byPath.set(path.resolve(file.path), file.file_id);
      if (file.current_path) byPath.set(path.resolve(file.current_path), file.file_id);
    }
  } catch {
    // No rendered outputs yet.
  }
  return byPath;
}

function fileUrlFor(byPath, filePath) {
  if (!filePath) return null;
  const id = byPath.get(path.resolve(filePath));
  return id ? `/api/file?id=${encodeURIComponent(id)}` : null;
}

function streamRegisteredFile(req, res, outputDir, fileId) {
  const { fd, path: filePath, bytes } = openRegisteredOutput(outputDir, fileId);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const total = Number(bytes);
  const range = req.headers.range;

  const cleanup = () => {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  };

  if (range && /^bytes=\d*-\d*$/.test(range)) {
    const [rawStart, rawEnd] = range.slice(6).split('-');
    const start = rawStart ? Number(rawStart) : 0;
    const end = rawEnd ? Math.min(Number(rawEnd), total - 1) : total - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
      cleanup();
      res.writeHead(416, { 'Content-Range': `bytes */${total}` }).end();
      return;
    }
    res.writeHead(206, {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') {
      cleanup();
      res.end();
      return;
    }
    const stream = fs.createReadStream(null, { fd, start, end, autoClose: true });
    stream.on('error', () => res.destroy());
    res.once('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Content-Length': total,
    ...(ext === '.mid' || ext === '.midi' ? { 'Content-Disposition': `attachment; filename="${path.basename(filePath)}"` } : {}),
  });
  if (req.method === 'HEAD') {
    cleanup();
    res.end();
    return;
  }
  const stream = fs.createReadStream(null, { fd, autoClose: true });
  stream.on('error', () => res.destroy());
  res.once('close', () => stream.destroy());
  stream.pipe(res);
}

function createStudioRouter({ outputDir = DEFAULT_OUTPUT_DIR, toolset = process.env.SOUNDMCP_TOOLSET?.trim() || 'studio', onAdaptivePack = null } = {}) {
  const mcpSessions = new Map();

  function getSession(sessionId) {
    if (sessionId && mcpSessions.has(sessionId)) return mcpSessions.get(sessionId);
    const id = sessionId || randomUUID();
    const handler = createMcpHandler({ toolset, outputDir });
    const session = { id, handler };
    if (mcpSessions.size > 64) {
      const oldest = mcpSessions.keys().next().value;
      mcpSessions.delete(oldest);
    }
    mcpSessions.set(id, session);
    return session;
  }

  async function handleMcp(req, res) {
    const incomingSession = req.headers['mcp-session-id'];
    if (req.method === 'DELETE') {
      if (incomingSession) mcpSessions.delete(incomingSession);
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'GET') {
      const { handler } = getSession(incomingSession);
      sendJson(res, 200, {
        name: 'soundmcp',
        version: VERSION,
        transport: 'streamable-http',
        endpoint: '/mcp',
        toolset,
        tools: handler.tools.map((t) => ({ name: t.name, title: t.title })),
        prompts: listPrompts(handler.tools).map((p) => ({ name: p.name, title: p.title, description: p.description })),
        resources: listRecentResources(outputDir, 20),
      });
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'GET, POST, DELETE' }).end();
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: error.message } });
      return;
    }

    const session = getSession(incomingSession);
    const messages = Array.isArray(body) ? body : [body];
    const responses = [];
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        responses.push({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } });
        continue;
      }
      const reply = await session.handler.dispatch(msg, null);
      if (reply) responses.push(reply);
    }

    const headers = { 'Mcp-Session-Id': session.id };
    if (!responses.length) {
      res.writeHead(202, headers).end();
      return;
    }
    sendJson(res, 200, Array.isArray(body) ? responses : responses[0], headers);
  }

  function safeProjectPath(candidate) {
    if (typeof candidate !== 'string' || !candidate.trim()) throw new Error('Missing project_path.');
    const resolved = path.resolve(candidate);
    const root = path.resolve(outputDir);
    const rel = path.relative(root, resolved);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error('Project must be inside the studio output directory.');
    }
    return resolved;
  }

  async function handleApi(req, res, url) {
    const { pathname, searchParams } = url;

    if (pathname === '/api/catalog' && req.method === 'GET') {
      const [music, sfx, ambiences, sounds] = await Promise.all([
        callTool('list_catalog', { category: 'music' }),
        callTool('list_catalog', { category: 'sfx' }),
        callTool('list_catalog', { category: 'ambiences' }),
        callTool('list_catalog', { category: 'sounds' }),
      ]);
      sendJson(res, 200, {
        music: music.structuredContent,
        sfx: sfx.structuredContent,
        ambiences: ambiences.structuredContent,
        sounds: sounds.structuredContent,
      });
      return true;
    }

    if (pathname === '/api/mcp/info' && req.method === 'GET') {
      const { handler } = getSession(null);
      sendJson(res, 200, {
        version: VERSION,
        toolset,
        tools: handler.tools.map((t) => ({ name: t.name, title: t.title, description: t.description.split('\n')[0] })),
        prompts: listPrompts(handler.tools),
        resources: listRecentResources(outputDir, 25),
      });
      return true;
    }

    if (pathname === '/api/outputs' && req.method === 'GET') {
      const file_type = searchParams.get('file_type') || undefined;
      const limit = Math.min(100, Math.max(1, Number(searchParams.get('limit') || 40)));
      const listing = manageOutputs(outputDir, { action: 'list', state: 'active', ...(file_type && { file_type }), limit });
      const files = listing.files.map((f) => ({
        ...f,
        name: path.basename(f.path),
        url: `/api/file?id=${encodeURIComponent(f.file_id)}`,
      }));
      sendJson(res, 200, { ...listing, files });
      return true;
    }

    if (pathname === '/api/file' && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = searchParams.get('id');
      if (!id) {
        sendJson(res, 400, { error: 'Missing file id.' });
        return true;
      }
      streamRegisteredFile(req, res, outputDir, id);
      return true;
    }

    if (pathname === '/api/score' && req.method === 'GET') {
      const project_path = safeProjectPath(searchParams.get('project_path'));
      const start_bar = Math.max(1, Number(searchParams.get('start_bar') || 1));
      const bars = Math.min(12, Math.max(1, Number(searchParams.get('bars') || 4)));
      const result = await callTool('inspect_score', { project_path, start_bar, bars });
      sendJson(res, 200, result.structuredContent);
      return true;
    }

    if (req.method !== 'POST') return false;
    const body = await readJsonBody(req);

    if (pathname === '/api/music/draft') {
      const args = {
        brief: String(body.brief || '').trim() || 'Calm ambient exploration with soft felt piano',
        variants: Math.min(3, Math.max(1, Number(body.variants || 2))),
        output_dir: outputDir,
        use_preferences: false,
        ...(Number.isInteger(body.seed) && { seed: body.seed }),
        ...(body.palette && ['studio', 'synth'].includes(body.palette) && { palette: body.palette }),
        ...(body.phrasing && ['lyrical', 'balanced', 'rhythmic'].includes(body.phrasing) && { phrasing: body.phrasing }),
      };
      const result = await callTool('draft_music', args);
      const data = result.structuredContent;
      const byPath = buildFileIndex(outputDir);
      sendJson(res, 200, {
        ...data,
        candidates: (data.candidates || []).map((c) => ({
          ...c,
          preview_url: fileUrlFor(byPath, c.preview_path),
        })),
      });
      return true;
    }

    if (pathname === '/api/music/create') {
      const args = {
        style: body.style || 'lofi',
        duration_seconds: Math.min(120, Math.max(5, Number(body.duration_seconds || 24))),
        format: body.format || 'both',
        loop: Boolean(body.loop),
        save_project: true,
        output_dir: outputDir,
        ...(body.title && { title: String(body.title).slice(0, 80) }),
        ...(body.key && { key: String(body.key).slice(0, 40) }),
        ...(Number.isFinite(Number(body.tempo)) && body.tempo !== '' && { tempo: Math.min(220, Math.max(40, Number(body.tempo))) }),
        ...(Number.isInteger(body.seed) && { seed: body.seed }),
        ...(body.palette && ['studio', 'synth'].includes(body.palette) && { palette: body.palette }),
      };
      const result = await callTool('create_music', args);
      const data = result.structuredContent;
      const byPath = buildFileIndex(outputDir);
      const wavFile = (data.files || []).find((f) => f.format === 'wav');
      const midiFile = (data.files || []).find((f) => f.format === 'midi');
      sendJson(res, 200, {
        ...data,
        wav_url: fileUrlFor(byPath, wavFile?.path),
        midi_url: fileUrlFor(byPath, midiFile?.path),
      });
      return true;
    }

    if (pathname === '/api/music/analyze') {
      const project_path = safeProjectPath(body.project_path);
      const result = await callTool('analyze_music', { project_path });
      sendJson(res, 200, result.structuredContent);
      return true;
    }

    if (pathname === '/api/sfx') {
      const count = body.count ? Math.min(12, Math.max(1, Number(body.count))) : 1;
      const args = {
        kind: body.kind || 'coin',
        output_dir: outputDir,
        ...(Number.isInteger(body.seed) && { seed: body.seed }),
        ...(Number.isFinite(Number(body.pitch_semitones)) && body.pitch_semitones !== '' && { pitch_semitones: Number(body.pitch_semitones) }),
        ...(Number.isFinite(Number(body.attack_ms)) && body.attack_ms !== '' && { attack_ms: Number(body.attack_ms) }),
        ...(count >= 2 && {
          variants: {
            count,
            pitch_spread: Math.max(0, Math.min(12, Number(body.pitch_spread ?? 0.8))),
            attack_spread_ms: Math.max(0, Math.min(100, Number(body.attack_spread_ms ?? 12))),
          },
        }),
      };
      const result = await callTool('create_sfx', args);
      const data = result.structuredContent;
      const byPath = buildFileIndex(outputDir);
      sendJson(res, 200, {
        ...data,
        url: fileUrlFor(byPath, data.path),
        variants: (data.variants || []).map((v) => ({ ...v, url: fileUrlFor(byPath, v.path) })),
      });
      return true;
    }

    if (pathname === '/api/ambience') {
      const args = {
        kind: body.kind || 'rain',
        duration_seconds: Math.min(60, Math.max(5, Number(body.duration_seconds || 12))),
        output_dir: outputDir,
        ...(Number.isInteger(body.seed) && { seed: body.seed }),
      };
      const result = await callTool('create_ambience', args);
      const data = result.structuredContent;
      const byPath = buildFileIndex(outputDir);
      sendJson(res, 200, { ...data, url: fileUrlFor(byPath, data.path) });
      return true;
    }

    if (pathname === '/api/sound/design') {
      const args = {
        brief: String(body.brief || '').trim() || 'Soft dark bell struck on warm metal',
        note: body.note || 'C4',
        output_dir: outputDir,
        ...(Number.isInteger(body.seed) && { seed: body.seed }),
      };
      const result = await callTool('design_sound', args);
      const data = result.structuredContent;
      const byPath = buildFileIndex(outputDir);
      sendJson(res, 200, { ...data, preview_url: fileUrlFor(byPath, data.preview_path || data.path) });
      return true;
    }

    if (pathname === '/api/sound/play') {
      const args = {
        instrument: body.instrument || 'tape-keys',
        output_dir: outputDir,
        ...(Number.isInteger(body.seed) && { seed: body.seed }),
        notes: Array.isArray(body.notes) && body.notes.length ? body.notes : [
          { at: 0, pitch: 'C4', duration: 0.55 },
          { at: 0.45, pitch: 'E4', duration: 0.55 },
          { at: 0.9, pitch: 'G4', duration: 0.65 },
          { at: 1.4, pitch: 'B4', duration: 0.9 },
        ],
      };
      const result = await callTool('play_sound', args);
      const data = result.structuredContent;
      const byPath = buildFileIndex(outputDir);
      sendJson(res, 200, { ...data, url: fileUrlFor(byPath, data.path) });
      return true;
    }

    if (pathname === '/api/sound/vary') {
      const patch_path = safeProjectPath(body.patch_path);
      const directions = Array.isArray(body.directions) && body.directions.length
        ? body.directions
        : ['darker', 'brighter', 'shorter'];
      const result = await callTool('vary_sound', {
        patch_path,
        directions,
        amount: Math.max(0.05, Math.min(1, Number(body.amount ?? 0.7))),
        output_dir: outputDir,
      });
      const data = result.structuredContent;
      const byPath = buildFileIndex(outputDir);
      sendJson(res, 200, {
        ...data,
        reference: data.reference ? { ...data.reference, preview_url: fileUrlFor(byPath, data.reference.preview_path) } : null,
        sounds: (data.sounds || []).map((s) => ({ ...s, preview_url: fileUrlFor(byPath, s.preview_path) })),
      });
      return true;
    }

    if (pathname === '/api/adaptive/prepare') {
      const project_path = safeProjectPath(body.project_path);
      const start_bar = Math.max(1, Number(body.start_bar || 2));
      const bars = Math.max(1, Math.min(8, Number(body.bars || 2)));
      const result = await callTool('finish_music', {
        project_path,
        output_dir: outputDir,
        format: 'wav',
        stems: false,
        adaptive: { loop_region: { start_bar, bars } },
      });
      const manifestPath = result.structuredContent?.adaptive?.manifest_path;
      if (manifestPath && onAdaptivePack) onAdaptivePack(manifestPath);
      sendJson(res, 200, {
        adaptive: result.structuredContent.adaptive,
        manifest_url: '/pack/manifest.json',
      });
      return true;
    }

    return false;
  }

  return async function routeRequest(req, res, url) {
    try {
      if (url.pathname === '/mcp') {
        await handleMcp(req, res);
        return true;
      }
      if (url.pathname.startsWith('/api/')) {
        const handled = await handleApi(req, res, url);
        if (!handled) sendJson(res, 404, { error: 'Unknown API route.' });
        return true;
      }
      return false;
    } catch (error) {
      const problem = errorDetails(error);
      sendJson(res, 400, { error: problem.message, ...(problem.hint && { hint: problem.hint }), ...(problem.code && { code: problem.code }) });
      return true;
    }
  };
}

module.exports = { createStudioRouter };
