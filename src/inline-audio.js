'use strict';

const { wavBuffer } = require('./dsp');
const { matchLevels, readWave } = require('./music-analysis');
const { ui } = require('./language');

const SAMPLE_RATE = 22050;
const SECONDS = 8;
const TOOLS = new Set(['draft_music', 'preview_music', 'compare_music_choices']);
const EXTENDED_INLINE_AUDIO_TOOLS = new Set([
  ...TOOLS,
  'play_sound',
  'compare_sounds',
  'design_sound',
  'vary_sound',
  'create_sfx',
  'create_ambience',
]);

function audition(file, arrival = 0, { stereo = false, maxSeconds = SECONDS } = {}) {
  const { L, R, sr } = readWave(file);
  const duration = L.length / sr;
  const seconds = Math.max(0.5, Math.min(20, maxSeconds));
  const start = Math.round(Math.min(Math.max(0, arrival - seconds / 2), Math.max(0, duration - seconds)) * sr);
  const step = sr / SAMPLE_RATE;
  const samples = Math.min(Math.round(seconds * SAMPLE_RATE), Math.floor((L.length - start) / step));
  const fadeIn = Math.round(0.008 * SAMPLE_RATE), fadeOut = Math.round(0.035 * SAMPLE_RATE);

  if (stereo) {
    const outL = new Float32Array(samples);
    const outR = new Float32Array(samples);
    for (let i = 0; i < samples; i++) {
      const from = start + i * step, to = Math.min(L.length, from + step);
      let sumL = 0, sumR = 0;
      for (let j = Math.floor(from); j < to; j++) {
        const w = Math.min(to, j + 1) - Math.max(from, j);
        sumL += L[j] * w;
        sumR += R[j] * w;
      }
      const norm = Math.max(1e-9, to - from);
      const fade = Math.min(1, i / fadeIn, (samples - 1 - i) / fadeOut);
      outL[i] = (sumL / norm) * fade;
      outR[i] = (sumR / norm) * fade;
    }
    return { L: outL, R: outR, sr: SAMPLE_RATE, mono: false };
  }

  const mono = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const from = start + i * step, to = Math.min(L.length, from + step);
    let sum = 0;
    for (let j = Math.floor(from); j < to; j++) {
      sum += (L[j] + R[j]) * (Math.min(to, j + 1) - Math.max(from, j));
    }
    const fade = Math.min(1, i / fadeIn, (samples - 1 - i) / fadeOut);
    mono[i] = sum * fade / (2 * (to - from));
  }
  return { L: mono, R: mono, sr: SAMPLE_RATE, mono: true };
}

function collectTakes(name, data) {
  if (name === 'draft_music') {
    return (data.candidates ?? []).map((candidate) => ({ file: candidate.preview_path, label: `${ui('Prise', 'Take')} ${candidate.id}` }));
  }
  if (name === 'preview_music' || name === 'compare_music_choices') {
    return (data.files ?? []).map(({ path: file, label, join_seconds }) => ({ file, label, join_seconds }));
  }
  if (name === 'play_sound') {
    return data.path ? [{ file: data.path, label: data.sound || ui('Extrait sonore', 'Sound excerpt') }] : [];
  }
  if (name === 'design_sound') {
    const file = data.preview_path || data.path;
    return file ? [{ file, label: data.title || data.patch_id || ui('Nouveau timbre', 'New timbre') }] : [];
  }
  if (name === 'compare_sounds') {
    return (data.files ?? []).map(({ path: file, label, sound }) => ({ file, label: label || sound || ui('Prise', 'Take') }));
  }
  if (name === 'vary_sound') {
    const list = [];
    if (data.reference?.preview_path) list.push({ file: data.reference.preview_path, label: ui('Référence', 'Reference') });
    for (const s of data.sounds ?? []) {
      if (s.preview_path) list.push({ file: s.preview_path, label: s.direction || s.label || ui('Variante', 'Variant') });
    }
    return list;
  }
  if (name === 'create_sfx') {
    if (Array.isArray(data.variants) && data.variants.length) {
      return data.variants.slice(0, 4).map((v, i) => ({ file: v.path, label: `${data.kind || 'sfx'} #${i + 1}` }));
    }
    return data.path ? [{ file: data.path, label: data.kind || 'sfx' }] : [];
  }
  if (name === 'create_ambience') {
    return data.path ? [{ file: data.path, label: data.kind || 'ambience' }] : [];
  }
  return [];
}

function appendInlineAudio(name, result, options = {}) {
  const data = result.structuredContent;
  if (!data) return;
  const takes = collectTakes(name, data).filter((t) => Boolean(t.file));
  if (!takes.length) return;
  const stereo = Boolean(options.stereo);
  const maxSeconds = Number.isFinite(options.maxSeconds) ? options.maxSeconds : SECONDS;
  const clips = takes.map(({ file, join_seconds }) => audition(file, join_seconds ?? data.region?.arrivalSeconds, { stereo, maxSeconds }));
  if (clips.length > 1) matchLevels(clips);
  const channelLabel = stereo ? ui('extrait audio stéréo', 'stereo audio excerpt') : ui('extrait audio mono', 'mono audio excerpt');
  for (const [i, clip] of clips.entries()) {
    const annotations = { audience: ['user'] };
    result.content.push(
      { type: 'text', text: `${takes[i].label} · ${channelLabel}`, annotations },
      { type: 'audio', mimeType: 'audio/wav', data: wavBuffer(clip.L, clip.R, clip.sr, clip.mono).toString('base64'), annotations },
    );
  }
}

module.exports = {
  appendInlineAudio,
  INLINE_AUDIO_TOOLS: TOOLS,
  EXTENDED_INLINE_AUDIO_TOOLS,
};
