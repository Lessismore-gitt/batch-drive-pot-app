import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import path from 'path';
import { fileURLToPath } from 'url';
import { google } from 'googleapis';
import OpenAI from 'openai';
import { Readable } from 'stream';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const DEFAULT_MODEL = 'gpt-image-1.5';
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const jobs = new Map();

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax' }
}));
app.use(express.static(path.join(__dirname, 'public')));

const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.readonly'
];

const DEFAULT_PROMPT = `Use image 1 as the plant source and image 2 as the pot source.

Preserve the plant from image 1 as faithfully as possible. Keep the original leaf shape, color variation, powdery plant texture, natural imperfections, and sharpness. Do not smooth, beautify, repaint, stylize, simplify, blur, recolor, or redesign the plant.

Only replace the original pot from image 1 with the pot from image 2.

Keep the pot from image 2 faithful in shape, material, rim structure, and color. Do not oversmooth the pot or repaint it unnaturally.

Place the plant naturally into the new pot with realistic scale, alignment, and believable perspective.

Add realistic dark soil inside the pot.

Keep the result as realistic product photography on a clean white background, no cast shadow, no extra objects, no extra plants, and no illustration look.`;

function getOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
}

function requireGoogleAuth(req, res, next) {
  if (!req.session.googleTokens) {
    return res.status(401).json({ error: 'Bạn chưa kết nối Google Drive.' });
  }
  next();
}

async function getDriveClient(req) {
  const auth = getOAuthClient();
  auth.setCredentials(req.session.googleTokens);
  auth.on('tokens', (tokens) => {
    req.session.googleTokens = { ...req.session.googleTokens, ...tokens };
  });
  return google.drive({ version: 'v3', auth });
}

function parseFolderId(input) {
  if (!input) return null;
  const s = String(input).trim();
  const match = s.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (match?.[1]) return match[1];
  if (/^[a-zA-Z0-9_-]{10,}$/.test(s)) return s;
  return null;
}

function normalizeMimeType(name = '', mimeType = '') {
  if (mimeType?.startsWith('image/')) return mimeType;
  const ext = path.extname(name).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

async function listImagesInFolder(drive, folderId) {
  const files = [];
  let pageToken;
  do {
    const resp = await drive.files.list({
      q: `'${folderId}' in parents and trashed=false`,
      fields: 'nextPageToken, files(id,name,mimeType,webViewLink)',
      pageSize: 1000,
      pageToken
    });
    files.push(...(resp.data.files || []).filter(f => (f.mimeType || '').startsWith('image/')));
    pageToken = resp.data.nextPageToken || undefined;
  } while (pageToken);
  return files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

async function ensureFolderExists(drive, folderId) {
  const resp = await drive.files.get({
    fileId: folderId,
    fields: 'id,name,mimeType,webViewLink'
  });
  if (resp.data.mimeType !== 'application/vnd.google-apps.folder') {
    throw new Error('Link output không phải folder Google Drive hợp lệ.');
  }
  return resp.data;
}

async function createOutputFolder(drive, name) {
  const resp = await drive.files.create({
    requestBody: { name, mimeType: 'application/vnd.google-apps.folder' },
    fields: 'id,name,webViewLink'
  });
  return resp.data;
}

async function downloadDriveFileBuffer(drive, fileId) {
  const resp = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'arraybuffer' });
  return Buffer.from(resp.data);
}

async function uploadBufferToDrive(drive, folderId, fileName, buffer, mimeType = 'image/png') {
  const resp = await drive.files.create({
    requestBody: { name: fileName, parents: [folderId] },
    media: {
      mimeType,
      body: Readable.from(buffer)
    },
    fields: 'id,name,webViewLink'
  });
  return resp.data;
}

function buildJobs(plants, pots, mode) {
  const pairs = [];
  if (mode === 'pair_by_index') {
    const len = Math.min(plants.length, pots.length);
    for (let i = 0; i < len; i++) pairs.push({ plant: plants[i], pot: pots[i] });
    return pairs;
  }
  if (mode === 'one_to_all_pots') {
    if (!plants.length) return [];
    return pots.map(pot => ({ plant: plants[0], pot }));
  }
  for (const plant of plants) for (const pot of pots) pairs.push({ plant, pot });
  return pairs;
}

function sanitizeBaseName(name) {
  return name
    .replace(/\.[^.]+$/, '')
    .replace(/[^\p{L}\p{N}\-_ ]/gu, '')
    .trim()
    .replace(/\s+/g, '_')
    .slice(0, 80) || 'image';
}

function getPrompt(customPrompt) {
  if (typeof customPrompt === 'string' && customPrompt.trim()) {
    return customPrompt.trim();
  }
  return DEFAULT_PROMPT;
}

async function generateEditedImage({ plantBuffer, plantName, plantMimeType, potBuffer, potName, potMimeType, model, prompt }) {
  const response = await openai.images.edit({
    model,
    image: [
      await OpenAI.toFile(plantBuffer, plantName, { type: plantMimeType }),
      await OpenAI.toFile(potBuffer, potName, { type: potMimeType })
    ],
    prompt,
    size: '1024x1024',
    quality: 'high',
    background: 'opaque',
    output_format: 'png',
    input_fidelity: 'high',
    n: 1
  });
  const b64 = response?.data?.[0]?.b64_json;
  if (!b64) throw new Error('OpenAI không trả về ảnh.');
  return Buffer.from(b64, 'base64');
}

function initJob(jobId) {
  const job = {
    id: jobId,
    status: 'queued',
    progress: 0,
    total: 0,
    completed: 0,
    failed: 0,
    outputFolderId: null,
    outputFolderLink: null,
    logs: [],
    results: [],
    startedAt: null,
    finishedAt: null,
    prompt: DEFAULT_PROMPT
  };
  jobs.set(jobId, job);
  return job;
}

function pushJobLog(job, message) {
  job.logs.unshift(`[${new Date().toLocaleTimeString()}] ${message}`);
  job.logs = job.logs.slice(0, 300);
}

async function runBatchJob({ req, jobId, plantFolderId, potFolderId, outputFolderId, mode, model, prompt }) {
  const job = jobs.get(jobId);
  if (!job) return;
  job.status = 'running';
  job.startedAt = new Date().toISOString();
  job.prompt = prompt;

  try {
    const drive = await getDriveClient(req);
    pushJobLog(job, 'Đang đọc folder cây...');
    const plants = await listImagesInFolder(drive, plantFolderId);
    pushJobLog(job, 'Đang đọc folder chậu...');
    const pots = await listImagesInFolder(drive, potFolderId);

    if (!plants.length) throw new Error('Folder cây không có ảnh hợp lệ.');
    if (!pots.length) throw new Error('Folder chậu không có ảnh hợp lệ.');

    const pairs = buildJobs(plants, pots, mode);
    if (!pairs.length) throw new Error('Không tạo được danh sách job.');
    job.total = pairs.length;
    pushJobLog(job, `Tổng số job: ${pairs.length}`);

    let out;
    if (outputFolderId) {
      out = await ensureFolderExists(drive, outputFolderId);
      pushJobLog(job, 'Dùng folder output do bạn chỉ định.');
    } else {
      out = await createOutputFolder(drive, `Batch Pot Results ${new Date().toISOString().replace(/[:.]/g, '-')}`);
      pushJobLog(job, 'Đã tạo folder output mới.');
    }

    job.outputFolderId = out.id;
    job.outputFolderLink = out.webViewLink || `https://drive.google.com/drive/folders/${out.id}`;

    for (const item of pairs) {
      const plantNameBase = sanitizeBaseName(item.plant.name);
      const potNameBase = sanitizeBaseName(item.pot.name);
      try {
        pushJobLog(job, `Đang xử lý ${plantNameBase} + ${potNameBase}`);
        const [plantBuffer, potBuffer] = await Promise.all([
          downloadDriveFileBuffer(drive, item.plant.id),
          downloadDriveFileBuffer(drive, item.pot.id)
        ]);

        const edited = await generateEditedImage({
          plantBuffer,
          plantName: item.plant.name,
          plantMimeType: normalizeMimeType(item.plant.name, item.plant.mimeType),
          potBuffer,
          potName: item.pot.name,
          potMimeType: normalizeMimeType(item.pot.name, item.pot.mimeType),
          model,
          prompt
        });

        const outputName = `${plantNameBase}__${potNameBase}.png`;
        const uploaded = await uploadBufferToDrive(drive, out.id, outputName, edited, 'image/png');

        job.results.push({
          plant: item.plant.name,
          pot: item.pot.name,
          outputName,
          fileId: uploaded.id,
          webViewLink: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
          status: 'done'
        });
        job.completed += 1;
        pushJobLog(job, `Xong: ${item.plant.name} + ${item.pot.name}`);
      } catch (err) {
        const errorMessage = err?.message || 'Lỗi không xác định';
        job.failed += 1;
        job.results.push({
          plant: item.plant.name,
          pot: item.pot.name,
          status: 'failed',
          error: errorMessage
        });
        pushJobLog(job, `Lỗi: ${item.plant.name} + ${item.pot.name} -> ${errorMessage}`);
      }
      job.progress = Math.round(((job.completed + job.failed) / job.total) * 100);
    }

    job.status = 'done';
    job.finishedAt = new Date().toISOString();
    pushJobLog(job, 'Hoàn tất batch.');
  } catch (err) {
    job.status = 'failed';
    job.finishedAt = new Date().toISOString();
    pushJobLog(job, `Batch thất bại: ${err.message}`);
  }
}

app.get('/api/config', (req, res) => {
  res.json({
    defaultPrompt: DEFAULT_PROMPT,
    defaultModel: process.env.OPENAI_IMAGE_MODEL || DEFAULT_MODEL
  });
});

app.get('/auth/google', (req, res) => {
  const auth = getOAuthClient();
  const url = auth.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: GOOGLE_SCOPES });
  res.redirect(url);
});

app.get('/auth/google/callback', async (req, res) => {
  try {
    const auth = getOAuthClient();
    const { code } = req.query;
    const { tokens } = await auth.getToken(code);
    req.session.googleTokens = tokens;
    res.redirect('/');
  } catch (err) {
    res.status(500).send(`Google OAuth lỗi: ${err.message}`);
  }
});

app.post('/auth/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/auth/status', (req, res) => {
  res.json({ connected: Boolean(req.session.googleTokens) });
});

app.post('/api/batch/start', requireGoogleAuth, async (req, res) => {
  try {
    const {
      plantFolderLink,
      potFolderLink,
      outputFolderLink,
      mode,
      model,
      prompt
    } = req.body;

    const plantFolderId = parseFolderId(plantFolderLink);
    const potFolderId = parseFolderId(potFolderLink);
    const outputFolderId = outputFolderLink ? parseFolderId(outputFolderLink) : null;

    if (!plantFolderId) return res.status(400).json({ error: 'Link folder cây không hợp lệ.' });
    if (!potFolderId) return res.status(400).json({ error: 'Link folder chậu không hợp lệ.' });
    if (outputFolderLink && !outputFolderId) return res.status(400).json({ error: 'Link folder kết quả không hợp lệ.' });

    const jobId = `job_${Date.now()}`;
    initJob(jobId);

    runBatchJob({
      req,
      jobId,
      plantFolderId,
      potFolderId,
      outputFolderId,
      mode: mode || 'all_x_all',
      model: model || process.env.OPENAI_IMAGE_MODEL || DEFAULT_MODEL,
      prompt: getPrompt(prompt)
    });

    res.json({ ok: true, jobId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/batch/:jobId', requireGoogleAuth, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Không tìm thấy job.' });
  res.json(job);
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
