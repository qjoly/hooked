/*
 * The Show your work extension's agent tools: show_image, show_video, show_audio. hooked renders
 * their calls as a media card in the conversation, straight from the transcript (core: server/util.js
 * toolShowWork); the tool itself only checks that the file is there. Offered only while the
 * `showWork` setting is on (extension.json `toolsWhen`), at their historical place after get_digest
 * (`after`): their descriptions and that place are part of every session's prompt prefix.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];
const VIDEO_EXT = ['.mp4', '.m4v', '.webm', '.mov'];
const AUDIO_EXT = ['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.oga', '.opus', '.flac'];

function showFile(exts, kind) {
  return (a) => {
    for (const f of [a.path, a.compare]) {
      if (f == null) continue;
      if (typeof f !== 'string' || !path.isAbsolute(f)) return { error: `${f}: an absolute path is expected` };
      if (!exts.includes(path.extname(f).toLowerCase())) return { error: `${f}: not a supported ${kind} (${exts.join(', ')})` };
      let st;
      try { st = fs.statSync(f); } catch (_) { return { error: `${f}: file not found` }; }
      if (st.size > 50 * 1024 * 1024) return { error: `${f}: larger than 50 MB` };
    }
    return { ok: true, data: `Shown to the user in hooked. You do not see the ${kind}.` };
  };
}

const CHANGES = {
  type: 'array',
  description: 'What changed, a few words each: { title, detail?, at? (seconds into the recording) }',
  items: {
    type: 'object',
    properties: { title: { type: 'string' }, detail: { type: 'string' }, at: { type: 'number' } },
    required: ['title'],
  },
};
const SUMMARY = {
  type: 'array',
  description: 'Results of checks you actually ran, at most 3 lines: { label, ok, passed?, total? }',
  items: {
    type: 'object',
    properties: { label: { type: 'string' }, ok: { type: 'boolean' }, passed: { type: 'number' }, total: { type: 'number' } },
    required: ['label', 'ok'],
  },
};
const SHOW_PROPS = {
  path: { type: 'string', description: 'Absolute path of the file' },
  title: { type: 'string', description: 'Short caption' },
  url: { type: 'string', description: 'The page shown, if any (adds an Open page link)' },
  compare: { type: 'string', description: 'Absolute path of the same view before the change' },
  changes: CHANGES,
  summary: SUMMARY,
};

const CHECKS = {
  type: 'array',
  description: 'Checks run: { name, ok, at? (seconds into the recording) }',
  items: {
    type: 'object',
    properties: { name: { type: 'string' }, ok: { type: 'boolean' }, at: { type: 'number' } },
    required: ['name', 'ok'],
  },
};
// show_video / show_audio: same card, plus checks pinned to a moment in the recording.
const TIMED_SCHEMA = {
  type: 'object',
  properties: { ...SHOW_PROPS, checks: CHECKS },
  required: ['path'],
  additionalProperties: false,
};

module.exports = () => ({ tools: [
  {
    after: ['get_digest', 'get_stats', 'search_sessions'],
    name: 'show_image',
    description:
      'Shows an image file to the user, inline in the hooked conversation. Accepts PNG, JPEG, WebP and GIF.\n\n' +
      'Use it without being asked whenever you have made or changed something visual, before you say the work is done: ' +
      'screenshot a page or component with headless Playwright, or show a design concept, chart, slide or generated image. ' +
      "Do this instead of asking the user to open a file or a localhost URL. Don't use it when nothing visual changed.\n\n" +
      'When the image shows work you changed, also pass `changes` and `compare` (an image of the same view from before the ' +
      'change), so both are shown side by side. Pass `summary` only for checks you actually ran.\n\n' +
      "The image goes to the user's screen, not to you. Read the file yourself only if you need to check it.",
    inputSchema: { type: 'object', properties: SHOW_PROPS, required: ['path'], additionalProperties: false },
    run: showFile(IMAGE_EXT, 'image'),
  },
  {
    after: 'show_image',
    name: 'show_video',
    description:
      'Plays a video file to the user, inline in the hooked conversation. Accepts MP4, WebM and MOV.\n\n' +
      'Use it without being asked to show recordings: after building or fixing an interactive feature, record a headless ' +
      'Playwright run that clicks through it and play that, rather than asking the user to try it themselves. Also use it ' +
      'for animations and video cuts you have made.\n\n' +
      'When the video shows work you changed, pass `changes`, each with `at` (the second it appears), and `checks` for what ' +
      'you tested, also with `at`. For a fix, record the same steps on the old version and pass that file as `compare`: ' +
      'the two play side by side, in sync. Pass `summary` only for checks you actually ran.\n\n' +
      'Keep clips short (50 MB max). You do not see the video.',
    inputSchema: TIMED_SCHEMA,
    run: showFile(VIDEO_EXT, 'video'),
  },
  {
    after: 'show_video',
    name: 'show_audio',
    description:
      'Plays an audio file to the user, inline in the hooked conversation. Accepts MP3, M4A, WAV, OGG, Opus and FLAC.\n\n' +
      'Use it without being asked whenever you have made or changed something audible: a generated or edited track, a ' +
      'sound effect, a text-to-speech render, the output of an audio pipeline. Do this instead of asking the user to open ' +
      'a file or a localhost URL.\n\n' +
      'When the clip is work you changed, pass `changes`, each with `at` (the second it happens), and `checks` for what ' +
      'you tested, also with `at`. For a fix, pass the old render as `compare`: the two are shown side by side, each ' +
      'with its own player. Pass `summary` only for checks you actually ran.\n\n' +
      'Keep clips short (50 MB max). You do not hear the audio.',
    inputSchema: TIMED_SCHEMA,
    run: showFile(AUDIO_EXT, 'audio'),
  },
] });
