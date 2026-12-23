'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ui } = require('./language');
const { openRegisteredOutput, manageOutputs } = require('./output-library');
const { SoundMcpError } = require('./tool-errors');
const { confinePath } = require('./http-guard');
const { STYLE_IDS } = require('./styles');
const { SFX_IDS } = require('./sfx');
const { AMBIENCE_IDS } = require('./ambience');
const { INSTRUMENTS } = require('./dsp');

const MAX_RESOURCE_BYTES = 16 * 1024 * 1024;
const MIME_TYPES = { '.wav': 'audio/wav', '.mid': 'audio/midi', '.midi': 'audio/midi', '.json': 'application/json' };
const RESOURCE_TEMPLATE = {
  uriTemplate: 'soundmcp://outputs/{file_id}{?directory}',
  name: 'registered_output',
  title: ui('Sortie enregistrée', 'Registered output'),
  description: ui('Ouvre une sortie par file_id dans son dossier de rendu.', 'Read an output by file_id in its render directory.'),
};
const guides = {
  adaptive_loop: {
    title: ui('Préparer une boucle adaptative', 'Prepare an adaptive loop'),
    description: ui('Compare des raccords, puis livre intro, boucle et sortie avec leur manifeste.', 'Compare transitions, then deliver intro, loop, outro, and their manifest.'),
    arguments: [
      { name: 'project_path', required: true, description: ui('Chemin du projet éditable.', 'Path of the editable project.') },
      { name: 'section', required: false, description: ui('Section à auditionner.', 'Section to audition.') },
    ],
  },
  blind_timbres: {
    title: ui('Comparer des timbres à l’aveugle', 'Compare timbres blind'),
    description: ui('Prépare des prises anonymes de la même phrase à sonie égale.', 'Prepare anonymous loudness-matched takes of one phrase.'),
    arguments: [{ name: 'instruments', required: true, description: ui(
      'Deux à quatre identifiants de list_catalog séparés par des virgules.',
      'Two to four list_catalog IDs separated by commas.',
    ) }],
  },
  sfx_variation_pack: {
    title: ui('Produire un pack de variantes SFX', 'Build an SFX variation pack'),
    description: ui('Génère une famille de prises reproductibles pour un effet sonore et prépare leur écoute.', 'Generate a reproducible family of takes for a sound effect and queue them for audition.'),
    arguments: [
      { name: 'kind', required: true, description: ui('Identifiant SFX issu de list_catalog(category=sfx).', 'SFX ID from list_catalog(category=sfx).') },
      { name: 'count', required: false, description: ui('Nombre de variantes entre 2 et 12 (défaut 4).', 'Number of variants between 2 and 12 (default 4).') },
    ],
  },
  score_polish: {
    title: ui('Diagnostiquer et polir une partition', 'Diagnose and polish a score'),
    description: ui('Analyse la sonie et les chevauchements harmoniques, lit la partition, propose des retouches et compare avant/après.', 'Analyze loudness and harmonic overlaps, inspect bars, apply targeted edits, and compare before/after.'),
    arguments: [
      { name: 'project_path', required: true, description: ui('Chemin du projet éditable.', 'Path of the editable project.') },
      { name: 'section', required: false, description: ui('Section à vérifier en priorité.', 'Section to prioritize.') },
    ],
  },
  collection_from_theme: {
    title: ui('Décliner un thème en collection', 'Expand a theme into a collection'),
    description: ui('Extrait un motif et ses accords d’un projet pour composer trois pistes cohérentes.', 'Extract a motif and chords from a project to draft three cohesive tracks.'),
    arguments: [
      { name: 'project_path', required: true, description: ui('Chemin du projet source.', 'Path of the source project.') },
      { name: 'start_bar', required: false, description: ui('Mesure de départ de l’extrait (défaut 1).', 'Starting bar of the excerpt (default 1).') },
    ],
  },
};

function listPrompts(tools) {
  const names = new Set(tools.map(({ name }) => name));
  const available = [];
  if (names.has('compare_music_choices') && names.has('finish_music')) available.push('adaptive_loop');
  if (names.has('compare_sounds') || names.has('audition_sound')) available.push('blind_timbres');
  if (names.has('create_sfx') || names.has('render_preset')) available.push('sfx_variation_pack');
  if (names.has('analyze_music') && names.has('inspect_score') && names.has('edit_music')) available.push('score_polish');
  if (names.has('draft_music')) available.push('collection_from_theme');
  return available.map((name) => ({ name, ...guides[name] }));
}

function getPrompt(name, args, tools) {
  const prompt = listPrompts(tools).find((entry) => entry.name === name);
  if (!prompt) throw new SoundMcpError('PROMPT_NOT_FOUND', ui('Parcours inconnu dans ce profil.', 'Workflow not found in this toolset.'));
  for (const argument of prompt.arguments) {
    if ((argument.required || args[argument.name] !== undefined) &&
        (typeof args[argument.name] !== 'string' || !args[argument.name].trim())) {
      throw new SoundMcpError('INCOMPATIBLE_PARAMETERS', ui(`Renseigne ${argument.name}.`, `Supply ${argument.name}.`));
    }
  }
  let text;
  if (name === 'adaptive_loop') {
    const call = { project_path: args.project_path, criterion: 'loop', inline_audio: true, ...(args.section && { section: args.section }) };
    text = ui(
      `Appelle compare_music_choices avec ${JSON.stringify(call)}. Fais écouter les prises sur deux tours et attends le choix. Appelle ensuite finish_music avec project_path=${JSON.stringify(args.project_path)}, format="wav" et l’objet adaptive de la prise choisie. Remets adaptive.manifest_path et les trois WAV qui l’accompagnent.`,
      `Call compare_music_choices with ${JSON.stringify(call)}. Let the listener hear the two-turn takes and wait for their choice. Then call finish_music with project_path=${JSON.stringify(args.project_path)}, format="wav", and the selected take’s adaptive object. Deliver adaptive.manifest_path and its three WAV files.`,
    );
  } else if (name === 'blind_timbres') {
    const sounds = args.instruments.split(',').map((item) => item.trim()).filter(Boolean).map((instrument) => ({ instrument }));
    if (sounds.length < 2 || sounds.length > 4) throw new SoundMcpError('INCOMPATIBLE_PARAMETERS', ui(
      'Donne deux à quatre identifiants de timbre.', 'Supply two to four instrument IDs.',
    ));
    const combined = tools.some((tool) => tool.name === 'audition_sound');
    const tool = combined ? 'audition_sound' : 'compare_sounds';
    const call = { ...(combined && { mode: 'comparison' }), sounds, blind: true };
    text = ui(
      `Appelle ${tool} avec ${JSON.stringify(call)}. Présente les prises anonymes à sonie égale. Ouvre reveal_path seulement après le choix pour retrouver le timbre retenu.`,
      `Call ${tool} with ${JSON.stringify(call)}. Present the anonymous loudness-matched takes. Open reveal_path after the listener chooses to identify the selected sound.`,
    );
  } else if (name === 'sfx_variation_pack') {
    const count = args.count ? Number(args.count) : 4;
    if (!Number.isInteger(count) || count < 2 || count > 12) {
      throw new SoundMcpError('INCOMPATIBLE_PARAMETERS', ui('count doit être un entier entre 2 et 12.', 'count must be an integer between 2 and 12.'));
    }
    const combined = tools.some((tool) => tool.name === 'render_preset');
    const tool = combined ? 'render_preset' : 'create_sfx';
    const call = { ...(combined && { mode: 'effect' }), kind: args.kind.trim(), variants: { count, pitch_spread: 0.8, attack_spread_ms: 12 } };
    text = ui(
      `Appelle ${tool} avec ${JSON.stringify(call)}. Liste chaque variante avec son file_id et ses écarts de hauteur/attaque, puis propose d’affiner la prise choisie via source_file_id.`,
      `Call ${tool} with ${JSON.stringify(call)}. List each variant with its file_id and pitch/attack offsets, then offer to refine the chosen take via source_file_id.`,
    );
  } else if (name === 'score_polish') {
    const target = args.section ? ` (${args.section})` : '';
    text = ui(
      `Appelle analyze_music avec ${JSON.stringify({ project_path: args.project_path })} pour repérer les harmonicOverlaps et l’équilibre des pupitres${target}. Ouvre ensuite inspect_score sur les mesures concernées, propose une retouche ciblée via edit_music, puis vérifie l’amélioration avec preview_music ou compare_music_choices.`,
      `Call analyze_music with ${JSON.stringify({ project_path: args.project_path })} to check harmonicOverlaps and part balance${target}. Then call inspect_score on the affected bars, propose targeted changes with edit_music, and verify with preview_music or compare_music_choices.`,
    );
  } else {
    const startBar = args.start_bar ? Number(args.start_bar) : 1;
    if (!Number.isInteger(startBar) || startBar < 1) {
      throw new SoundMcpError('INCOMPATIBLE_PARAMETERS', ui('start_bar doit être un entier >= 1.', 'start_bar must be an integer >= 1.'));
    }
    const call = {
      source_excerpt: { project_path: args.project_path, region: { start_bar: startBar, bars: 2 } },
      briefs: [
        ui('Exploration calme au piano feutré', 'Calm exploration with felt piano'),
        ui('Tension discrète avec cordes pizzicato et basse', 'Subtle tension with pizzicato strings and bass'),
        ui('Final lumineux en ouverture harmonique', 'Bright finale opening up harmonically'),
      ],
    };
    text = ui(
      `Appelle inspect_score sur ${JSON.stringify(args.project_path)} pour confirmer les mesures autour de ${startBar}, puis appelle draft_music avec ${JSON.stringify(call)} afin de créer une collection cohérente partageant le thème d’origine.`,
      `Call inspect_score on ${JSON.stringify(args.project_path)} to confirm the bars around ${startBar}, then call draft_music with ${JSON.stringify(call)} to draft a cohesive collection sharing the original theme.`,
    );
  }
  return { description: prompt.description, messages: [{ role: 'user', content: { type: 'text', text } }] };
}

function outputUri(fileId, outputDir) {
  return `soundmcp://outputs/${encodeURIComponent(fileId)}?directory=${encodeURIComponent(outputDir)}`;
}

function listRecentResources(defaultOutputDir, limit = 50) {
  try {
    const listing = manageOutputs(defaultOutputDir, { action: 'list', state: 'active', limit });
    return listing.files
      .filter((file) => MIME_TYPES[path.extname(file.path).toLowerCase()])
      .map((file) => ({
        uri: outputUri(file.file_id, defaultOutputDir),
        name: path.basename(file.path),
        title: `${file.tool} · ${path.basename(file.path)}`,
        description: `${file.file_type || 'file'} · ${file.created_at}`,
        mimeType: MIME_TYPES[path.extname(file.path).toLowerCase()],
      }));
  } catch {
    return [];
  }
}

const SOUND_CATALOG_IDS = Object.keys(INSTRUMENTS).sort();
const SECTION_ALIASES = ['Intro', 'Theme', 'Bridge', 'Outro'];

function completeArgument(ref, argument, defaultOutputDir) {
  const name = typeof argument?.name === 'string' ? argument.name : '';
  const raw = typeof argument?.value === 'string' ? argument.value : '';
  const query = raw.trim().toLowerCase();
  let values = [];
  let prefix = '';

  if (name === 'instruments') {
    const parts = raw.split(',');
    const last = (parts.pop() ?? '').trim().toLowerCase();
    prefix = parts.length ? `${parts.map((p) => p.trim()).filter(Boolean).join(', ')}, ` : '';
    values = SOUND_CATALOG_IDS.filter((id) => !last || id.toLowerCase().includes(last))
      .map((id) => `${prefix}${id}`);
  } else if (name === 'style') {
    values = STYLE_IDS.filter((id) => !query || id.toLowerCase().startsWith(query));
  } else if (name === 'kind') {
    const pool = ref?.name === 'ambience' ? AMBIENCE_IDS : ref?.name === 'sfx_variation_pack' ? SFX_IDS : [...SFX_IDS, ...AMBIENCE_IDS];
    values = pool.filter((id) => !query || id.toLowerCase().startsWith(query));
  } else if (name === 'section') {
    values = SECTION_ALIASES.filter((s) => !query || s.toLowerCase().startsWith(query));
  } else if (name === 'count') {
    values = Array.from({ length: 11 }, (_, i) => String(i + 2)).filter((v) => !query || v.startsWith(query));
  } else if (name === 'start_bar') {
    values = ['1', '2', '5', '9'].filter((v) => !query || v.startsWith(query));
  } else if (name === 'project_path') {
    try {
      const listing = manageOutputs(defaultOutputDir, { action: 'list', file_type: 'project', state: 'active', limit: 30 });
      values = listing.files.map((f) => f.current_path || f.path).filter((p) => !query || p.toLowerCase().includes(query));
    } catch {
      values = [];
    }
  } else if (name === 'file_id') {
    try {
      const listing = manageOutputs(defaultOutputDir, { action: 'list', state: 'active', limit: 30 });
      values = listing.files.map((f) => f.file_id).filter((id) => !query || id.toLowerCase().startsWith(query));
    } catch {
      values = [];
    }
  }

  const capped = values.slice(0, 20);
  return { completion: { values: capped, total: values.length, hasMore: values.length > capped.length } };
}

function readOutputResource(uri, defaultOutputDir, confineTo = null) {
  let parsed;
  try { parsed = new URL(uri); } catch { /* invalid URI */ }
  if (parsed?.protocol !== 'soundmcp:' || parsed.host !== 'outputs' || !/^\/[^/]+$/.test(parsed.pathname) ||
      parsed.username || parsed.password || parsed.hash || [...parsed.searchParams.keys()].some((key) => key !== 'directory')) {
    throw new SoundMcpError('RESOURCE_NOT_FOUND', ui('Ressource SoundMCP inconnue.', 'Unknown SoundMCP resource.'));
  }
  let fileId;
  try { fileId = decodeURIComponent(parsed.pathname.slice(1)); } catch {
    throw new SoundMcpError('RESOURCE_NOT_FOUND', ui('Identifiant de ressource invalide.', 'Invalid resource identifier.'));
  }
  const requested = parsed.searchParams.get('directory') || defaultOutputDir;
  const outputDir = confineTo ? confinePath(requested, confineTo) : path.resolve(requested);
  const { fd, path: file, bytes } = openRegisteredOutput(outputDir, fileId);
  try {
    const mimeType = MIME_TYPES[path.extname(file).toLowerCase()];
    if (!mimeType) throw new SoundMcpError('RESOURCE_NOT_FOUND', ui('Format de ressource inconnu.', 'Unsupported resource format.'));
    if (bytes > MAX_RESOURCE_BYTES) {
      throw new SoundMcpError('RESOURCE_TOO_LARGE', ui(
        'Cette sortie dépasse la limite de 16 Mio pour une ressource. Utilise son chemin local.',
        'This output exceeds the 16 MiB resource limit. Use its local path.',
      ));
    }
    const buffer = Buffer.alloc(Number(bytes));
    let offset = 0;
    while (offset < buffer.length) {
      const read = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!read) throw new SoundMcpError('OUTPUT_CHANGED', ui('Le fichier a changé pendant la lecture.', 'The file changed during the read.'));
      offset += read;
    }
    return { contents: [{ uri, mimeType, ...(mimeType === 'application/json'
      ? { text: buffer.toString('utf8') } : { blob: buffer.toString('base64') }) }] };
  } finally {
    fs.closeSync(fd);
  }
}

function attachOutputResources(result) {
  const data = result.structuredContent;
  const tracked = data?.managed_outputs;
  const candidates = tracked?.files ?? (data?.file_id && data.current_path ? [data] : []);
  const outputDir = tracked?.output_dir ?? data?.output_dir;
  if (!outputDir || !candidates.length) return;
  const preferred = new Set([data.adaptive?.manifest_path, data.report_path, data.project_path, data.preview_path, data.path]);
  const selected = [...candidates.filter(({ path: file }) => preferred.has(file)), ...candidates.filter(({ path: file }) => !preferred.has(file))]
    .filter(({ path: file }) => MIME_TYPES[path.extname(file).toLowerCase()]).slice(0, 3);
  for (const file of selected) result.content.push({ type: 'resource_link', uri: outputUri(file.file_id, outputDir),
    name: path.basename(file.path), mimeType: MIME_TYPES[path.extname(file.path).toLowerCase()] });
}

module.exports = {
  RESOURCE_TEMPLATE,
  listPrompts,
  getPrompt,
  listRecentResources,
  completeArgument,
  readOutputResource,
  attachOutputResources,
};
