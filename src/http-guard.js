'use strict';

// Protection du serveur HTTP : qui peut appeler (hôte, origine, jeton) et où il peut écrire.
// Le serveur stdio n'est pas concerné : il agit pour la personne qui l'a lancé.

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { createHash, timingSafeEqual } = require('node:crypto');
const { ui } = require('./language');
const { SoundMcpError } = require('./tool-errors');

const MIN_TOKEN_LENGTH = 16;
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1']);
const PATH_FIELD = /(?:^|_)(?:paths?|dir|directory|folder|file)$/;

/** Lit les variables SOUNDMCP_HTTP_*. Refuse une ouverture au réseau sans jeton. */
function httpSettings(env = process.env) {
  const host = env.SOUNDMCP_HTTP_HOST?.trim() || '127.0.0.1';
  const token = env.SOUNDMCP_HTTP_TOKEN?.trim() || undefined;
  const allowedHosts = (env.SOUNDMCP_HTTP_ALLOWED_HOSTS ?? '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean);
  const open = !LOOPBACK_NAMES.has(host.toLowerCase());
  const hint = ui(`Définis SOUNDMCP_HTTP_TOKEN avec au moins ${MIN_TOKEN_LENGTH} caractères tirés au hasard.`,
    `Set SOUNDMCP_HTTP_TOKEN to at least ${MIN_TOKEN_LENGTH} random characters.`);
  if (token && token.length < MIN_TOKEN_LENGTH) {
    throw new SoundMcpError('WEAK_TOKEN', ui('Le jeton HTTP est trop court.', 'The HTTP token is too short.'), hint);
  }
  if ((open || allowedHosts.length) && !token) {
    throw new SoundMcpError('TOKEN_REQUIRED', ui('Ouvrir le studio au-delà de cette machine exige un jeton.',
      'Opening the studio beyond this machine requires a token.'), hint);
  }
  return { host, token, allowedHosts, open };
}

function hostName(header) {
  const match = /^(?:\[([0-9a-f:.]+)\]|([^\s:/@[\]]+))(?::\d{1,5})?$/i.exec(header ?? '');
  return match && (match[1] ?? match[2]).toLowerCase();
}

function sameOrigin(origin, host) {
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && url.host === host.toLowerCase();
  } catch {
    return false;
  }
}

/** Jeton présenté en Bearer (clients MCP) ou comme mot de passe Basic (navigateur). */
function presentedToken(header) {
  const [, scheme, value] = /^(Bearer|Basic) +(\S+)$/i.exec(header ?? '') ?? [];
  if (!scheme) return '';
  if (scheme.toLowerCase() === 'bearer') return value;
  const pair = Buffer.from(value, 'base64').toString('utf8');
  return pair.slice(pair.indexOf(':') + 1);
}

const digest = (value) => createHash('sha256').update(value).digest();

/**
 * Rend une fonction (req, res, pathname) qui répond 401 ou 403 et rend false si la requête est refusée.
 * Le contrôle de Host arrête le rebinding DNS : la page piégée garde son propre nom dans cet en-tête.
 */
function createHttpGuard({ token, allowedHosts = [], open = false } = {}) {
  const expected = token && digest(token);
  const knownHost = (name) => LOOPBACK_NAMES.has(name) || allowedHosts.includes(name) || (open && net.isIP(name) > 0);

  return function guard(req, res, pathname) {
    const { host, origin, authorization, 'sec-fetch-site': site } = req.headers;
    const name = hostName(host);
    const foreignPage = site !== undefined && !['same-origin', 'none'].includes(site) &&
      !(pathname === '/' && ['GET', 'HEAD'].includes(req.method));
    if (!name || !knownHost(name) || (origin !== undefined && !sameOrigin(origin, host)) || foreignPage) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: ui('Hôte ou origine refusés. Ajoute un nom de domaine avec SOUNDMCP_HTTP_ALLOWED_HOSTS.',
        'Host or origin refused. Add a domain name with SOUNDMCP_HTTP_ALLOWED_HOSTS.') }));
      return false;
    }
    if (expected && !timingSafeEqual(digest(presentedToken(authorization)), expected)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'WWW-Authenticate': 'Basic realm="SoundMCP", charset="UTF-8"' });
      res.end(JSON.stringify({ error: ui('Jeton requis : en-tête Authorization: Bearer, ou mot de passe dans le navigateur.',
        'Token required: Authorization: Bearer header, or password in the browser.') }));
      return false;
    }
    return true;
  };
}

const isPathField = (name) => PATH_FIELD.test(name);

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Chemin réel de ce qui existe déjà, pour qu'un lien ne fasse pas sortir du dossier. */
function realExisting(candidate) {
  for (let probe = candidate; ; probe = path.dirname(probe)) {
    try {
      return fs.realpathSync(probe);
    } catch (error) {
      const dangling = fs.lstatSync(probe, { throwIfNoEntry: false });
      if (error.code !== 'ENOENT' || dangling || path.dirname(probe) === probe) return undefined;
    }
  }
}

/** Rend le chemin absolu, ou refuse. Le contrôle du texte passe avant tout accès au disque. */
function confinePath(value, outputDir) {
  const root = path.resolve(outputDir);
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);
  const resolved = path.resolve(root, value);
  if (!value.includes('\0') && (within(root, resolved) || within(realRoot, resolved))) {
    const real = realExisting(resolved);
    if (real && within(realRoot, real)) return resolved;
  }
  throw new SoundMcpError('PATH_OUTSIDE_OUTPUT',
    ui('Par HTTP, les chemins restent dans le dossier de sortie du serveur.', 'Over HTTP, paths must stay inside the server output directory.'),
    ui('Utilise un chemin rendu par un outil, ou le serveur stdio pour un accès local libre.',
      'Use a path returned by a tool, or the stdio server for unrestricted local access.'));
}

/** Copie des arguments d'un outil dont chaque champ de chemin, à toute profondeur, est confiné. */
function confinePaths(value, outputDir, isPath = false) {
  if (typeof value === 'string') return isPath && value ? confinePath(value, outputDir) : value;
  if (Array.isArray(value)) return value.map((item) => confinePaths(item, outputDir, isPath));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, confinePaths(item, outputDir, isPathField(name))]));
}

module.exports = { httpSettings, createHttpGuard, confinePath, confinePaths, isPathField };
