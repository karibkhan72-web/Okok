/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
// Full-stack server for The Hot Seat: serves the Vite dev app or built dist/,
// signals WebRTC sessions to the Gemini Live Duplex Interactions API, and runs
// the Gemini 4 Hydrogen live semantic momentum tracker + post-round debate judge.

import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GoogleGenAI, Type } from '@google/genai';

import { isApiKeyError } from './src/lib/apiKeyError.js';
import {
  LIVE_API_DEFAULT_HOST,
  LIVE_API_VERSION,
  LIVE_THINKING_LEVEL,
} from './src/lib/mixtapeLive.js';
import {
  ALLOWED_VOICES,
  buildClipAlignPrompt,
  buildClipAlignSystemInstruction,
  buildDebateSystemInstruction,
  buildJudgePrompt,
  buildMomentumPrompt,
  createClipAlignResponseSchema,
  createJudgeResponseSchema,
  createMomentumResponseSchema,
  DEFAULT_VOICE,
  JUDGE_MODEL,
  JUDGE_SYSTEM_INSTRUCTION,
  LIVE_MODEL,
  MOMENTUM_SYSTEM_INSTRUCTION,
  resolveJudgeModel,
} from './src/lib/prompts.js';
import {
  buildEmptyTranscriptVerdict,
  clampString,
  normalizeVerdict,
  safeNumber,
  sanitizeNoEmDash,
} from './src/lib/verdict.js';

function isProductionRuntime() {
  if (process.env.VITE_DEV === 'true' && process.env.NODE_ENV === 'development') {
    return false;
  }
  return Boolean(
    process.env.K_SERVICE ||
      process.env.APP_URL ||
      process.env.NODE_ENV === 'production' ||
      process.argv.includes('--prod'),
  );
}

const PROD = isProductionRuntime();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DIST = resolve(fileURLToPath(new URL('.', import.meta.url)), 'dist');

const MAX_JUDGE_BODY_BYTES = 128 * 1024;
const MAX_ALIGN_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SDP_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 30_000;
const INTERACTION_ID_RE = /^[a-zA-Z0-9._-]{1,256}$/;
const SHOWCASE_RUN_APP_HOST_RE = /^[a-z0-9-]+-853813963450\.[a-z0-9-]+\.run\.app$/;
const APPROVED_AI_STUDIO_HOST_RE = /^(?:[a-z0-9-]+\.)*ai\.studio$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const JUDGE_RESPONSE_SCHEMA = createJudgeResponseSchema(Type);
const MOMENTUM_RESPONSE_SCHEMA = createMomentumResponseSchema(Type);
const CLIP_ALIGN_RESPONSE_SCHEMA = createClipAlignResponseSchema(Type);

/** Returns the server-side Gemini API key, or empty string if unset. */
function serverKey() {
  const key =
    process.env.GOOGLE_GENAI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    process.env.API_KEY ||
    '';
  return key && !key.startsWith('MY_') && key !== 'PLACEHOLDER_API_KEY' ? key.trim() : '';
}

class HttpError extends Error {
  /** @param {number} status @param {string} message @param {string} [code] @param {number} [retryAfterSec] */
  constructor(status, message, code, retryAfterSec) {
    super(message);
    this.status = status;
    this.code = code || '';
    this.retryAfterSec = retryAfterSec;
  }
}

// ---------------------------------------------------------------------------
// Client IP extraction, bounded rate limiting, and per-IP concurrency caps.
// ---------------------------------------------------------------------------

function isPrivateOrLoopbackIp(ip) {
  const clean = String(ip || '').trim().toLowerCase().replace(/^::ffff:/, '');
  if (!clean) return true;
  if (clean === '::1' || clean.startsWith('127.') || clean.startsWith('10.')) return true;
  if (clean.startsWith('192.168.') || clean.startsWith('169.254.')) return true;
  if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80:')) return true;
  const m172 = /^172\.(\d+)\./.exec(clean);
  if (m172) {
    const oct = Number(m172[1]);
    if (oct >= 16 && oct <= 31) return true;
  }
  return false;
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '');
  if (xff) {
    const hops = xff
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean);
    while (hops.length > 1 && isPrivateOrLoopbackIp(hops[hops.length - 1])) {
      hops.pop();
    }
    if (hops.length > 0) {
      return hops[hops.length - 1];
    }
  }
  return String(req.socket?.remoteAddress || 'unknown');
}

const MAX_RATE_KEYS = 4096;
const rateWindows = new Map();
const activeRequestsByIp = new Map();

function enforceLimit(key, max, windowMs = 60_000) {
  const now = Date.now();
  let bucket = rateWindows.get(key);
  if (bucket) {
    rateWindows.delete(key);
  }
  if (!bucket || now - bucket.start >= windowMs) {
    bucket = { start: now, count: 0 };
  }
  if (rateWindows.size >= MAX_RATE_KEYS) {
    const oldestKey = rateWindows.keys().next().value;
    if (oldestKey !== undefined) rateWindows.delete(oldestKey);
  }
  rateWindows.set(key, bucket);
  if (++bucket.count > max) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.start + windowMs - now) / 1000));
    throw new HttpError(429, 'Too many requests. Wait a moment and try again.', 'RATE_LIMITED', retryAfterSec);
  }
}

function acquireConcurrency(ip, maxConcurrent = 4) {
  const current = activeRequestsByIp.get(ip) || 0;
  if (current >= maxConcurrent) {
    throw new HttpError(429, 'Too many concurrent requests. Try again shortly.', 'RATE_LIMITED', 5);
  }
  if (activeRequestsByIp.size >= MAX_RATE_KEYS && !activeRequestsByIp.has(ip)) {
    const oldestKey = activeRequestsByIp.keys().next().value;
    if (oldestKey !== undefined) activeRequestsByIp.delete(oldestKey);
  }
  activeRequestsByIp.set(ip, current + 1);
  return () => {
    const next = (activeRequestsByIp.get(ip) || 1) - 1;
    if (next <= 0) {
      activeRequestsByIp.delete(ip);
    } else {
      activeRequestsByIp.set(ip, next);
    }
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateWindows) {
    if (now - bucket.start > 120_000) rateWindows.delete(key);
  }
}, 30_000).unref();

function normalizeSafeStatus(status) {
  const code = Number(status) || 500;
  if (code === 403) return 401;
  if (code === 502 || code === 503 || code === 504) return 500;
  if (code >= 400 && code < 600) return code;
  return 500;
}

function stripMarkdownFences(rawText) {
  const trimmed = (typeof rawText === 'string' ? rawText : '').trim();
  if (!trimmed) return '';
  return trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function isValidWavBase64(b64) {
  if (typeof b64 !== 'string' || b64.length < 60 || b64.length % 4 !== 0) return false;
  if (!BASE64_RE.test(b64)) return false;
  try {
    const header = Buffer.from(b64.slice(0, 16), 'base64');
    if (header.length < 12) return false;
    return header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WAVE';
  } catch {
    return false;
  }
}

function isAllowedOrigin(origin) {
  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const appUrlRaw = String(process.env.APP_URL || '').trim();
  if (appUrlRaw) {
    try {
      const appUrl = new URL(appUrlRaw);
      if (originUrl.origin === appUrl.origin) return true;
    } catch {
      // Ignore malformed APP_URL.
    }
  }
  const host = originUrl.hostname.toLowerCase();
  if (originUrl.protocol === 'https:') {
    if (host === 'aistudio.google.com') return true;
    if (APPROVED_AI_STUDIO_HOST_RE.test(host)) return true;
    if (SHOWCASE_RUN_APP_HOST_RE.test(host)) return true;
  }
  if (!isProductionRuntime() && (host === 'localhost' || host === '127.0.0.1')) {
    return true;
  }
  return false;
}

function isSameOriginRequest(req) {
  const site = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    return isAllowedOrigin(origin);
  }
  return site === 'same-origin';
}

// ---------------------------------------------------------------------------
// Live semantic momentum + post-round Judge runners (Gemini 4 Hydrogen)
// ---------------------------------------------------------------------------

function normalizeMomentum(raw) {
  const userShare = Math.max(15, Math.min(85, Math.round(safeNumber(raw?.userShare, 50))));
  const leader =
    raw?.leader === 'USER' || raw?.leader === 'GEMINI' || raw?.leader === 'EVEN'
      ? raw.leader
      : userShare >= 54
        ? 'USER'
        : userShare <= 46
          ? 'GEMINI'
          : 'EVEN';
  const reason = sanitizeNoEmDash(clampString(raw?.reason || 'Dead heat on the merits.', 90));
  return { userShare, leader, reason };
}

async function runMomentum({ topic, userStance, geminiStance, transcript, judgeModel }) {
  const apiKey = serverKey();
  if (!apiKey) {
    throw new HttpError(500, 'Service is not configured.', 'MISSING_KEY');
  }

  const model = resolveJudgeModel(judgeModel);
  const prompt = buildMomentumPrompt({ topic, userStance, geminiStance, transcript });
  const ai = new GoogleGenAI({ apiKey });
  const config = {
    systemInstruction: MOMENTUM_SYSTEM_INSTRUCTION,
    responseMimeType: 'application/json',
    responseSchema: MOMENTUM_RESPONSE_SCHEMA,
    temperature: 0.2,
    maxOutputTokens: 8192,
    abortSignal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  };
  if (model === JUDGE_MODEL) {
    config.thinkingConfig = { thinkingLevel: 'LOW' };
  }
  const response = await ai.models.generateContent({
    model,
    contents: prompt,
    config,
  });

  const text = stripMarkdownFences(response?.text);
  try {
    return normalizeMomentum(JSON.parse(text || '{}'));
  } catch {
    return { userShare: 50, leader: 'EVEN', reason: 'Too close to call.' };
  }
}

async function runJudge({ topic, userStance, geminiStance, transcript, durationSec, judgeModel }) {
  const apiKey = serverKey();
  if (!apiKey) {
    throw new HttpError(500, 'Service is not configured.', 'MISSING_KEY');
  }

  const model = resolveJudgeModel(judgeModel);
  const prompt = buildJudgePrompt({
    topic,
    userStance,
    geminiStance,
    transcript,
    durationSec,
  });

  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.generateContent({
    model,
    contents: prompt,
    config: {
      systemInstruction: JUDGE_SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: JUDGE_RESPONSE_SCHEMA,
      temperature: 0.4,
      abortSignal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    },
  });

  const text = stripMarkdownFences(response?.text);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(500, 'The judge returned an unreadable verdict. Try ending the round again.');
  }
  return normalizeVerdict(parsed, durationSec);
}

function normalizeAlignedSegments(rawSegments, durationSec) {
  const maxDur = Math.max(0.5, safeNumber(durationSec, 8));
  if (!Array.isArray(rawSegments)) return [];
  const cleaned = rawSegments
    .slice(0, 40)
    .map((seg) => {
      const speaker = seg?.speaker === 'GEMINI' ? 'GEMINI' : 'ME';
      const startSec = Math.max(0, Math.min(maxDur - 0.18, safeNumber(seg?.startSec, 0)));
      const endSec = Math.max(
        startSec + 0.18,
        Math.min(maxDur, safeNumber(seg?.endSec, startSec + 1.2)),
      );
      const text = sanitizeNoEmDash(clampString(seg?.text || '', 220));
      return { speaker, startSec, endSec, text };
    })
    .filter((seg) => seg.text.length > 0)
    .sort((a, b) => a.startSec - b.startSec);

  // Enforce non-overlapping order and prevent impossible edge stubs (>6.5 words/sec).
  const out = [];
  for (const seg of cleaned) {
    const prev = out[out.length - 1];
    const startSec = prev ? Math.max(seg.startSec, prev.endSec) : seg.startSec;
    const endSec = Math.min(maxDur, seg.endSec);
    const dur = endSec - startSec;
    if (dur < 0.18) continue;
    const words = seg.text.split(/\s+/).filter(Boolean);
    const maxWords = Math.max(1, Math.ceil(dur * 6.5));
    let finalWords = words;
    if (words.length > maxWords) {
      finalWords = startSec < 0.25 ? words.slice(-maxWords) : words.slice(0, maxWords);
    }
    out.push({ speaker: seg.speaker, startSec, endSec, text: finalWords.join(' ') });
  }
  return out;
}

async function runAlignClip({
  audioBase64,
  durationSec,
  topic,
  userStance,
  geminiStance,
  transcriptHints,
  userSpans,
  geminiSpans,
  judgeModel,
}) {
  const apiKey = serverKey();
  if (!apiKey) {
    throw new HttpError(500, 'Service is not configured.', 'MISSING_KEY');
  }

  const model = resolveJudgeModel(judgeModel);
  const prompt = buildClipAlignPrompt({
    durationSec,
    topic,
    userStance,
    geminiStance,
    transcriptHints,
    userSpans,
    geminiSpans,
  });

  const ai = new GoogleGenAI({ apiKey });
  const config = {
    systemInstruction: buildClipAlignSystemInstruction(durationSec),
    responseMimeType: 'application/json',
    responseSchema: CLIP_ALIGN_RESPONSE_SCHEMA,
    temperature: 0.0,
    maxOutputTokens: 8192,
    abortSignal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  };
  if (model === JUDGE_MODEL) {
    config.thinkingConfig = { thinkingLevel: 'LOW' };
  }
  const response = await ai.models.generateContent({
    model,
    contents: [
      {
        role: 'user',
        parts: [
          {
            inlineData: {
              mimeType: 'audio/wav',
              data: audioBase64,
            },
          },
          { text: prompt },
        ],
      },
    ],
    config,
  });

  const text = stripMarkdownFences(response?.text) || '{}';
  try {
    const parsed = JSON.parse(text);
    return normalizeAlignedSegments(parsed?.segments, durationSec);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// HTTP & Security Headers
// ---------------------------------------------------------------------------

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
};

// Note: no frame-ancestors / X-Frame-Options here on purpose. AI
// Studio shows the app inside its own iframe and sets the framing policy at its
// proxy; denying framing here would blank the app.
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://apis.google.com",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com https://steady-phosphene-75v9p.firebaseapp.com",
  "frame-src 'self' https://steady-phosphene-75v9p.firebaseapp.com https://accounts.google.com",
  "img-src 'self' data: blob: https://*.googleusercontent.com",
  "media-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wav': 'audio/wav',
};

function sendJson(res, status, body, extraHeaders = {}) {
  const safeStatus = status >= 400 ? normalizeSafeStatus(status) : status;
  const payload = JSON.stringify(body);
  res.writeHead(safeStatus, {
    ...BASE_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJson(req, res, maxBytes) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
    throw new HttpError(415, 'Send application/json.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      req.pause();
      if (!res.headersSent) {
        sendJson(res, 413, { error: 'Request too large.' }, { Connection: 'close' });
        res.once('finish', () => req.destroy());
      } else {
        req.destroy();
      }
      return null;
    }
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Fall through to 400.
  }
  throw new HttpError(400, 'Invalid JSON.');
}

function sanitizeTranscript(rawTranscript) {
  if (!Array.isArray(rawTranscript)) return [];
  return rawTranscript
    .slice(0, 300)
    .map((item) => ({
      speaker: item?.speaker === 'YOU' ? 'YOU' : 'GEMINI',
      text: clampString(item?.text, 600),
      timestampSec: Math.max(0, Math.min(300, Number(item?.timestampSec) || 0)),
    }))
    .filter((item) => item.text.length > 0);
}

async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /api/health') {
    return sendJson(res, 200, { status: 'ok' });
  }

  if (!isSameOriginRequest(req)) {
    throw new HttpError(401, 'Unauthorized origin.');
  }

  if (route === 'POST /api/live/webrtc/start') {
    const ip = clientIp(req);
    enforceLimit(`webrtc:${ip}`, 20);
    const release = acquireConcurrency(ip, 4);
    try {
      const apiKey = serverKey();
      if (!apiKey) {
        throw new HttpError(500, 'Service is not configured.', 'MISSING_KEY');
      }

      const body = await readJson(req, res, MAX_JUDGE_BODY_BYTES);
      if (!body) return;
      const topic = clampString(body.topic, 240);
      const userStance = clampString(body.userStance, 120) || 'For';
      const geminiStance = clampString(body.geminiStance, 120) || 'Against';
      const rawVoice = typeof body.voiceName === 'string' ? body.voiceName.trim() : '';
      const voiceName = ALLOWED_VOICES.has(rawVoice) ? rawVoice : DEFAULT_VOICE;
      const isReconnect = Boolean(body.isReconnect);
      const offerSdp = typeof body.offerSdp === 'string' ? body.offerSdp : '';

      if (!topic) {
        throw new HttpError(400, 'Pick a topic to start the round.');
      }
      if (!offerSdp || offerSdp.length > MAX_SDP_BYTES || !offerSdp.startsWith('v=0')) {
        throw new HttpError(400, 'Invalid WebRTC SDP offer.');
      }

      const baseInstruction = buildDebateSystemInstruction({
        topic,
        userStance,
        geminiStance,
      });
      const initialInstruction = isReconnect
        ? `${baseInstruction}\n\nNote: This live session is reconnecting mid-round. Continue smoothly when the user speaks instead of restarting the debate.`
        : baseInstruction;

      const upstreamBase = `https://${LIVE_API_DEFAULT_HOST}/${LIVE_API_VERSION}`;
      const generationConfig = { speech_config: [{ voice: voiceName }] };
      if (typeof LIVE_THINKING_LEVEL === 'string' && LIVE_THINKING_LEVEL.trim()) {
        generationConfig.thinking_level = LIVE_THINKING_LEVEL.trim();
      }
      const createBody = {
        model: LIVE_MODEL,
        store: false,
        system_instruction: initialInstruction,
        generation_config: generationConfig,
      };

      const callUpstream = async (path, payload) => {
        const resp = await fetch(`${upstreamBase}${path}`, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(payload),
        });
        const text = await resp.text();
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        if (!resp.ok) {
          const msg =
            (json && json.error && (json.error.message || JSON.stringify(json.error))) ||
            text.slice(0, 240) ||
            `HTTP ${resp.status}`;
          const err = new Error(msg);
          err.status = resp.status;
          err.retryAfter = resp.headers.get('retry-after') || '';
          throw err;
        }
        return json || {};
      };

      try {
        const negotiate = async () => {
          const created = await callUpstream('/interactions', createBody);
          const interactionId = String(created.id || '').trim();
          if (!INTERACTION_ID_RE.test(interactionId)) {
            throw new Error('Invalid interaction id from upstream.');
          }
          const webrtcResp = await callUpstream(
            `/interactions/${encodeURIComponent(interactionId)}:webrtc`,
            { offer_sdp: offerSdp },
          );
          const answerSdp = String(webrtcResp.answer_sdp || webrtcResp.answerSdp || '');
          if (!answerSdp) {
            throw new Error('Missing answer_sdp from upstream WebRTC gateway.');
          }
          return { answerSdp };
        };

        let result;
        try {
          result = await negotiate();
        } catch (firstErr) {
          const st = Number(firstErr?.status) || 0;
          const msg = String(firstErr?.message || '');
          if (st === 502 || st === 503 || st === 504 || /Another client is already connected/i.test(msg)) {
            result = await negotiate();
          } else {
            throw firstErr;
          }
        }

        return sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const rawStatus = Number(err?.status) || 500;
        const detail = clampString(String(err?.message || 'WebRTC signaling failed.').split('\n')[0], 240);
        console.warn('Live WebRTC signaling failed:', rawStatus, detail);
        if (rawStatus === 429 || /RESOURCE_EXHAUSTED/i.test(detail)) {
          throw new HttpError(
            429,
            'Live session quota is temporarily busy. Please try again in a moment.',
            'RATE_LIMITED',
            Number(err?.retryAfter) || 15,
          );
        }
        if (isApiKeyError({ status: rawStatus, message: detail }, rawStatus)) {
          throw new HttpError(
            401,
            'The live session service could not authenticate this request. Try again shortly.',
            'API_KEY_ERROR',
          );
        }
        throw new HttpError(
          normalizeSafeStatus(rawStatus),
          'Unable to start the live WebRTC session. Try again.',
        );
      }
    } finally {
      release();
    }
  }

  if (route === 'POST /api/momentum') {
    const ip = clientIp(req);
    enforceLimit(`momentum:${ip}`, 40);
    const release = acquireConcurrency(ip, 4);
    try {
      const body = await readJson(req, res, MAX_JUDGE_BODY_BYTES);
      if (!body) return;
      const topic = clampString(body.topic, 240) || 'Untitled round';
      const userStance = clampString(body.userStance, 120) || 'For';
      const geminiStance = clampString(body.geminiStance, 120) || 'Against';
      const transcript = sanitizeTranscript(body.transcript);

      if (transcript.length === 0) {
        return sendJson(res, 200, {
          ok: true,
          momentum: { userShare: 50, leader: 'EVEN', reason: 'Listening for the opening exchange.' },
        });
      }

      try {
        const momentum = await runMomentum({
          topic,
          userStance,
          geminiStance,
          transcript,
          judgeModel: body.judgeModel,
        });
        return sendJson(res, 200, { ok: true, momentum });
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const rawStatus = Number(err?.status ?? err?.statusCode) || 500;
        const detail = clampString(String(err?.message || '').split('\n')[0], 180);
        console.warn('Momentum call failed:', rawStatus, detail);
        if (rawStatus === 429 || /RESOURCE_EXHAUSTED/i.test(detail)) {
          throw new HttpError(429, 'Rate limit reached. Please try again shortly.', 'RATE_LIMITED', 15);
        }
        throw new HttpError(normalizeSafeStatus(rawStatus), 'Could not evaluate momentum. Try again.');
      }
    } finally {
      release();
    }
  }

  if (route === 'POST /api/judge') {
    const ip = clientIp(req);
    enforceLimit(`judge:${ip}`, 15);
    const release = acquireConcurrency(ip, 4);
    try {
      const body = await readJson(req, res, MAX_JUDGE_BODY_BYTES);
      if (!body) return;
      const topic = clampString(body.topic, 240) || 'Untitled round';
      const userStance = clampString(body.userStance, 120) || 'For';
      const geminiStance = clampString(body.geminiStance, 120) || 'Against';
      const durationSec = Math.max(1, Math.min(180, Number(body.durationSec) || 90));
      const transcript = sanitizeTranscript(body.transcript);

      if (transcript.length === 0) {
        return sendJson(res, 200, { ok: true, verdict: buildEmptyTranscriptVerdict() });
      }

      try {
        const verdict = await runJudge({
          topic,
          userStance,
          geminiStance,
          transcript,
          durationSec,
          judgeModel: body.judgeModel,
        });
        return sendJson(res, 200, { ok: true, verdict });
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const rawStatus = Number(err?.status ?? err?.statusCode) || 500;
        const detail = clampString(String(err?.message || 'Judge request failed.').split('\n')[0], 240);
        console.warn('Judge call failed:', rawStatus || '', detail);
        if (rawStatus === 429 || /RESOURCE_EXHAUSTED/i.test(detail)) {
          throw new HttpError(429, 'Rate limit reached. Please try again shortly.', 'RATE_LIMITED', 15);
        }
        throw new HttpError(normalizeSafeStatus(rawStatus), 'Could not score this round. Try again.');
      }
    } finally {
      release();
    }
  }

  if (route === 'POST /api/align-clip') {
    const ip = clientIp(req);
    enforceLimit(`align:${ip}`, 20);
    const release = acquireConcurrency(ip, 4);
    try {
      const body = await readJson(req, res, MAX_ALIGN_BODY_BYTES);
      if (!body) return;
      const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
      const durationSec = Math.max(0.5, Math.min(30, Number(body.durationSec) || 8));
      const topic = clampString(body.topic, 240) || 'Untitled round';
      const userStance = clampString(body.userStance, 120) || 'For';
      const geminiStance = clampString(body.geminiStance, 120) || 'Against';
      const transcriptHints = Array.isArray(body.transcriptHints)
        ? body.transcriptHints.slice(0, 20).map((h) => ({
            speaker: h?.speaker === 'GEMINI' ? 'GEMINI' : 'ME',
            text: clampString(h?.text, 300),
            startSec: Math.max(0, Math.min(30, Number(h?.startSec) || 0)),
            endSec: Math.max(0, Math.min(30, Number(h?.endSec) || 0)),
          }))
        : [];
      const sanitizeSpans = (raw) =>
        Array.isArray(raw)
          ? raw.slice(0, 20).map((s) => ({
              startSec: Math.max(0, Math.min(30, Number(s?.startSec) || 0)),
              endSec: Math.max(0, Math.min(30, Number(s?.endSec) || 0)),
            }))
          : [];

      if (!audioBase64 || audioBase64.length < 100) {
        return sendJson(res, 200, { ok: true, segments: [] });
      }
      if (!isValidWavBase64(audioBase64)) {
        throw new HttpError(400, 'Invalid WAV audio payload.');
      }

      try {
        const segments = await runAlignClip({
          audioBase64,
          durationSec,
          topic,
          userStance,
          geminiStance,
          transcriptHints,
          userSpans: sanitizeSpans(body.userSpans),
          geminiSpans: sanitizeSpans(body.geminiSpans),
          judgeModel: body.judgeModel,
        });
        return sendJson(res, 200, { ok: true, segments, synced: segments.length > 0 });
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const rawStatus = Number(err?.status ?? err?.statusCode) || 500;
        const detail = clampString(String(err?.message || 'align_failed').split('\n')[0], 120);
        console.warn('Align-clip failed:', rawStatus, detail);
        if (rawStatus === 429 || /RESOURCE_EXHAUSTED/i.test(detail)) {
          throw new HttpError(429, 'Rate limit reached. Please try again shortly.', 'RATE_LIMITED', 15);
        }
        throw new HttpError(normalizeSafeStatus(rawStatus), 'Could not align highlight captions.');
      }
    } finally {
      release();
    }
  }

  throw new HttpError(404, 'Not found.');
}

function serveBuiltFile(req, res, url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, 'Bad request.');
  }
  const segments = pathname.split('/').filter(Boolean);
  if (segments.some((seg) => seg.startsWith('.') || seg === '..')) {
    throw new HttpError(404, 'Not found.');
  }
  const candidate = resolve(DIST, pathname.replace(/^\/+/, ''));
  if (candidate !== DIST && !candidate.startsWith(DIST + sep)) {
    throw new HttpError(400, 'Bad request.');
  }

  let isRegularFile = false;
  if (existsSync(candidate)) {
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      throw new HttpError(404, 'Not found.');
    }
    isRegularFile = stat.isFile();
  }
  const target = isRegularFile ? candidate : extname(candidate) ? '' : resolve(DIST, 'index.html');
  if (!target || !existsSync(target)) {
    throw new HttpError(404, 'Not found.');
  }
  const targetStat = lstatSync(target);
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    throw new HttpError(404, 'Not found.');
  }

  const type = MIME[extname(target).toLowerCase()] || 'application/octet-stream';
  const headers = { ...BASE_HEADERS, 'Content-Type': type };
  if (type.startsWith('text/html')) {
    headers['Content-Security-Policy'] = CSP;
    headers['Cache-Control'] = 'no-cache';
  } else if (url.pathname.startsWith('/assets/')) {
    headers['Cache-Control'] = 'public, max-age=31536000, immutable';
  }
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : readFileSync(target));
}

// ---------------------------------------------------------------------------
// Server Setup + Vite Middleware (WebRTC signaling via POST /api/live/webrtc/start)
// ---------------------------------------------------------------------------

let vite = null;
if (!PROD) {
  try {
    const viteMod = await import('vite');
    vite = await viteMod.createServer({
      appType: 'spa',
      server: { middlewareMode: true, hmr: false, allowedHosts: true },
    });
  } catch {
    vite = null;
  }
}

const server = createServer(async (req, res) => {
  try {
    if (!['GET', 'HEAD', 'POST'].includes(req.method || '')) {
      throw new HttpError(405, 'Method not allowed.');
    }
    const rawPath = String(req.url || '/').split('?')[0];
    if (rawPath.split('/').includes('..')) {
      throw new HttpError(400, 'Bad request.');
    }
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      return await handleApi(req, res, url);
    }
    if (req.method === 'POST') {
      throw new HttpError(405, 'Method not allowed.');
    }
    if (vite) {
      return vite.middlewares(req, res, () => sendJson(res, 404, { error: 'Not found.' }));
    }
    return serveBuiltFile(req, res, url);
  } catch (err) {
    if (res.headersSent) return void res.end();
    if (err instanceof HttpError) {
      const extraHeaders = err.retryAfterSec ? { 'Retry-After': String(err.retryAfterSec) } : {};
      return sendJson(
        res,
        err.status,
        { error: err.message, ...(err.code ? { code: err.code } : {}) },
        extraHeaders,
      );
    }
    console.warn('Request failed:', req.method, String(err?.message || err).split('\n')[0]);
    return sendJson(res, 500, { error: 'Something went wrong.' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`The Hot Seat listening on http://${HOST}:${PORT} (${PROD ? 'prod' : 'dev'})`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await vite?.close?.();
    server.close();
    process.exit(0);
  });
}
