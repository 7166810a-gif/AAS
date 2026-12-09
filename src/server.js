'use strict';

require('dotenv').config();

const crypto = require('node:crypto');
const express = require('express');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const GEMINI_TIMEOUT_MS = 50000;
const SESSION_TTL_MS = 20 * 60 * 1000;
const MAX_SESSIONS = 1500;
const sessions = new Map();

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false, limit: '32kb' }));
app.use(express.json({ limit: '32kb' }));

function timingSafeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function getRequestData(req) {
  return { ...(req.query || {}), ...(req.body || {}) };
}

function isSafeRecordingPath(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 500) return false;
  const value = input.trim();
  if (/^(https?:)?\/\//i.test(value)) return false;
  if (/[?#\\\u0000-\u001f]/.test(value)) return false;
  const normalized = value.replace(/^ivr2:/i, '').replace(/^\/+/, '');
  return normalized.length > 0 && normalized.split('/').every(part => part && part !== '.' && part !== '..');
}

function toYemotApiPath(recordingPath) {
  const clean = String(recordingPath || '').trim().replace(/^ivr2:/i, '').replace(/^\/+/, '');
  if (!isSafeRecordingPath(clean)) throw new Error('Invalid recording path');
  return 'ivr2:/' + clean;
}

function buildIvrResponse(text) {
  const safe = String(text || 'לא הצלחתי ליצור תשובה. אנא נסו שוב.')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 850);
  return 'read=t-' + (safe || 'לא התקבלה תשובה');
}

function sessionIdFromParams(data) {
  const candidates = [
    data.ApiCallId, data.ApiYFCallId, data.api_call_id, data.apiCallId,
    data.call_id, data.callid, data.CallId, data.CallID, data.CALLID,
    data.ApiPhone, data.phone, data.PHONE, data.phone_number, data.caller
  ];
  const found = candidates.find(value => typeof value === 'string' && value.trim());
  return found ? String(found).trim().slice(0, 120) : null;
}

function pruneSessions() {
  const now = Date.now();
  for (const [key, value] of sessions) {
    if (now - value.updatedAt > SESSION_TTL_MS) sessions.delete(key);
  }
  while (sessions.size > MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
}

function getSession(sessionId) {
  if (!sessionId) return [];
  pruneSessions();
  const session = sessions.get(sessionId);
  if (!session) return [];
  session.updatedAt = Date.now();
  return session.messages.slice(-8);
}

function saveSession(sessionId, messages) {
  if (!sessionId) return;
  pruneSessions();
  sessions.set(sessionId, {
    updatedAt: Date.now(),
    messages: messages.slice(-8)
  });
}

function requireIvrAccess(req, res, next) {
  const expected = process.env.ACCESS_KEY;
  if (!expected) {
    return res.status(200).type('text/plain; charset=utf-8')
      .send(buildIvrResponse('השירות אינו מוגדר עדיין. נא לפנות למנהל המערכת.'));
  }
  const data = getRequestData(req);
  const supplied = String(data.key || req.get('x-access-key') || '');
  if (!timingSafeEqualText(supplied, expected)) {
    return res.status(200).type('text/plain; charset=utf-8')
      .send(buildIvrResponse('הגישה לשירות נדחתה.'));
  }
  next();
}

async function downloadYemotRecording(recordingPath, token) {
  const apiBase = (process.env.YEMOT_API_BASE || 'https://www.call2all.co.il/ym/api').replace(/\/+$/, '');
  const url = new URL(apiBase + '/DownloadFile');
  url.searchParams.set('token', token);
  url.searchParams.set('path', toYemotApiPath(recordingPath));

  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) {
    throw new Error('Yemot recording download failed with HTTP ' + response.status);
  }

  const contentType = response.headers.get('content-type') || '';
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error('Empty recording received');
  if (buffer.length > MAX_AUDIO_BYTES) throw new Error('Recording exceeds size limit');
  if (contentType.includes('application/json') || buffer.subarray(0, 1).toString() === '{') {
    throw new Error('Yemot API returned an error instead of an audio file');
  }
  return { buffer, contentType };
}

function audioMimeType(recordingPath, contentType) {
  const ext = (String(recordingPath).split('.').pop() || '').toLowerCase();
  const map = {
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    mp4: 'audio/mp4',
    webm: 'audio/webm'
  };
  if (contentType && contentType.startsWith('audio/')) return contentType.split(';')[0];
  return map[ext] || 'audio/wav';
}

function readGeminiText(payload) {
  const parts = payload && payload.candidates &&
    payload.candidates[0] && payload.candidates[0].content &&
    payload.candidates[0].content.parts ? payload.candidates[0].content.parts : [];
  return parts.map(part => typeof part.text === 'string' ? part.text : '').join('').trim();
}

function parseAssistantTurn(rawText) {
  const tripleTicks = String.fromCharCode(96).repeat(3);
  const cleaned = String(rawText || '').trim()
    .replace(new RegExp('^' + tripleTicks + '(?:json)?\\s*', 'i'), '')
    .replace(new RegExp('\\s*' + tripleTicks + '$'), '');
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first < 0 || last <= first) throw new Error('Gemini returned invalid structured output');
    parsed = JSON.parse(cleaned.slice(first, last + 1));
  }

  const transcript = String(parsed.transcript || '').trim().slice(0, 2000);
  const answer = String(parsed.answer || '').trim().slice(0, 1200);
  if (!transcript || !answer) throw new Error('Gemini returned an incomplete answer');
  return { transcript, answer };
}

async function callGemini(requestBody) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_NOT_CONFIGURED');

  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(model) + ':generateContent';

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 429 || (payload.error && payload.error.status === 'RESOURCE_EXHAUSTED')) {
      throw new Error('GEMINI_FREE_QUOTA');
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error('GEMINI_AUTH_ERROR');
    }
    throw new Error('Gemini request failed with HTTP ' + response.status);
  }

  const text = readGeminiText(payload);
  if (!text) throw new Error('Gemini returned no text');
  return text;
}

async function generateAnswer(audio, recordingPath, sessionId) {
  const previous = getSession(sessionId);
  const systemPrompt = process.env.SYSTEM_PROMPT ||
    'אתה עוזר טלפוני חכם, מועיל, מדויק ואדיב. שוחח בעברית טבעית. ' +
    'ענה במשפטים קצרים וברורים שמתאימים להקראה בטלפון. ' +
    'התייחס להודעות הקודמות בשיחה ושמור על רצף. ' +
    'אם אינך יודע תשובה, אמור זאת בפשטות ואל תמציא עובדות. ' +
    'אל תשתמש בטבלאות, קישורים, Markdown או סימנים שקשה להקריא בקול.';

  const history = previous.map(message => ({
    role: message.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: message.content }]
  }));

  const mimeType = audioMimeType(recordingPath, audio.contentType);
  const contents = [
    ...history,
    {
      role: 'user',
      parts: [
        {
          text: 'האזן להקלטה המצורפת. היא מכילה את דברי המתקשר בעברית. ' +
            'הבן את הבקשה, תמלל אותה במדויק ככל האפשר, והשב לה בעברית קצרה וברורה. ' +
            'החזר JSON בלבד עם שני שדות: transcript שהוא תמלול דברי המתקשר, ' +
            'ו-answer שהיא התשובה שתוקרא למתקשר.'
        },
        {
          inline_data: {
            mime_type: mimeType,
            data: audio.buffer.toString('base64')
          }
        }
      ]
    }
  ];

  const raw = await callGemini({
    system_instruction: { parts: [{ text: systemPrompt }] },
    contents,
    generation_config: {
      temperature: 0.3,
      max_output_tokens: 350,
      response_mime_type: 'application/json',
      response_schema: {
        type: 'OBJECT',
        properties: {
          transcript: { type: 'STRING' },
          answer: { type: 'STRING' }
        },
        required: ['transcript', 'answer']
      }
    }
  });

  const turn = parseAssistantTurn(raw);
  saveSession(sessionId, [
    ...previous,
    { role: 'user', content: turn.transcript },
    { role: 'assistant', content: turn.answer }
  ]);
  return turn.answer;
}

app.get('/', (_req, res) => {
  res.type('text/plain; charset=utf-8')
    .send('AAS IVR AI is running with Gemini. See /health for status.');
});

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'aas-yemot-ivr-ai',
    model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    configured: {
      gemini: Boolean(process.env.GEMINI_API_KEY),
      yemot: Boolean(process.env.YEMOT_TOKEN),
      accessKey: Boolean(process.env.ACCESS_KEY),
      admin: Boolean(process.env.ADMIN_PASSWORD)
    },
    uptimeSeconds: Math.round(process.uptime())
  });
});

app.get('/admin', (req, res) => {
  const password = process.env.ADMIN_PASSWORD;
  const header = req.get('authorization') || '';
  const encoded = header.startsWith('Basic ') ? header.slice(6) : '';
  let supplied = '';
  try {
    supplied = Buffer.from(encoded, 'base64').toString('utf8').split(':').slice(1).join(':');
  } catch {}
  if (!password || !timingSafeEqualText(supplied, password)) {
    res.set('WWW-Authenticate', 'Basic realm="AAS IVR Admin"');
    return res.status(401).type('text/plain').send('Authentication required');
  }

  const page = [
    '<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>AAS — ניהול</title>',
    '<style>body{font-family:Arial,sans-serif;max-width:760px;margin:40px auto;padding:0 18px;background:#f6f7f9;color:#172033}',
    'main{background:white;padding:28px;border-radius:16px;box-shadow:0 4px 20px #0001}',
    'h1{margin-top:0}pre{white-space:pre-wrap;background:#f0f3f7;padding:14px;border-radius:10px}',
    'a{color:#2457b8}</style><main><h1>מערכת AAS — ניהול</h1>',
    '<p>השרת פעיל. מפתחות אינם מוצגים בפאנל.</p><p><a href="/health">בדיקת תקינות</a></p>',
    '<pre id="status">טוען מצב...</pre></main>',
    '<script>fetch("/health").then(r=>r.json()).then(x=>document.getElementById("status").textContent=JSON.stringify(x,null,2))',
    '.catch(()=>document.getElementById("status").textContent="לא ניתן לטעון מצב");</script></html>'
  ].join('');
  res.type('html').send(page);
});

async function ivrHandler(req, res) {
  const data = getRequestData(req);
  const recordingPath = String(data.rapi || data.recording || data.path || '').trim();
  const token = process.env.YEMOT_TOKEN || String(data.token || '').trim();

  if (!token) {
    return res.status(200).type('text/plain; charset=utf-8')
      .send(buildIvrResponse('חסר טוקן התחברות לימות המשיח בשרת.'));
  }
  if (!isSafeRecordingPath(recordingPath)) {
    return res.status(200).type('text/plain; charset=utf-8')
      .send(buildIvrResponse('לא התקבל נתיב הקלטה תקין.'));
  }

  try {
    const audio = await downloadYemotRecording(recordingPath, token);
    const sessionId = sessionIdFromParams(data);
    const answer = await generateAnswer(audio, recordingPath, sessionId);

    res.set('Cache-Control', 'no-store');
    return res.type('text/plain; charset=utf-8').send(buildIvrResponse(answer));
  } catch (error) {
    const code = error && error.message ? error.message : 'UNKNOWN_ERROR';
    console.error('[ivr] request failed:', code);

    let message = 'אירעה תקלה בעיבוד השאלה. אנא נסו שוב בעוד רגע.';
    if (code === 'GEMINI_FREE_QUOTA') {
      message = 'המכסה החינמית של שירות הבינה נוצלה כרגע. אנא נסו שוב מאוחר יותר.';
    } else if (code === 'GEMINI_AUTH_ERROR' || code === 'GEMINI_NOT_CONFIGURED') {
      message = 'שירות הבינה אינו מוגדר כראוי. נא לפנות למנהל המערכת.';
    } else if (code.includes('timed out') || code.includes('Timeout')) {
      message = 'העיבוד מתעכב. אנא נסו שוב בעוד רגע.';
    } else if (code === 'Gemini returned invalid structured output' ||
               code === 'Gemini returned an incomplete answer') {
      message = 'לא הצלחתי להבין את ההקלטה. אפשר לנסות שוב ולדבר ברור יותר.';
    }
    return res.status(200).type('text/plain; charset=utf-8').send(buildIvrResponse(message));
  }
}

app.all(['/run_transcription', '/api/ivr'], requireIvrAccess, (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') return res.sendStatus(405);
  return ivrHandler(req, res);
});

app.use((_req, res) => {
  res.status(404).type('text/plain').send('Not found');
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log('AAS IVR AI with Gemini listening on port ' + PORT);
  });
}

module.exports = {
  app,
  buildIvrResponse,
  isSafeRecordingPath,
  toYemotApiPath,
  timingSafeEqualText,
  sessionIdFromParams,
  audioMimeType,
  parseAssistantTurn
};
