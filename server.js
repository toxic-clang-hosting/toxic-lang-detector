require('dotenv').config();

const express = require('express');
const path    = require('path');
const http    = require('http');
const cors    = require('cors');
const { Octokit } = require('@octokit/rest');
const { analyzeMessages } = require('./src/analyzer');

const app  = express();
const PORT = process.env.PORT || 3000;

// GitHub Repository configuration
const octokit = new Octokit({ auth: process.env.GITHUB_TOKEN });
const REPO_OWNER = 'toxic-clang-hosting';
const REPO_NAME  = 'toxic-lang-detector';

// Server-side credentials — always override whatever the client sends
const SERVER_SETTINGS = {
  provider: process.env.PROVIDER || 'openai',
  model:    process.env.MODEL    || 'gpt-4o',
  apiKey:   process.env.API_KEY,
};

if (!SERVER_SETTINGS.apiKey) {
  console.error('ERROR: API_KEY is not set in .env');
  process.exit(1);
}

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'renderer')));

// AI Text Analysis Endpoint
app.post('/api/analyze', async (req, res) => {
  const { messages, settings } = req.body ?? {};
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > 500 ||
      messages.some(item => !item || typeof item.message !== 'string' ||
        !item.message.trim() || item.message.length > 2000 ||
        (item.context != null && (typeof item.context !== 'string' || item.context.length > 4000)))) {
    return res.status(400).json({ ok: false, error: 'messages must contain 1–500 valid chat messages' });
  }
  const delayMs = settings?.delayMs ?? 300;
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 5000) {
    return res.status(400).json({ ok: false, error: 'delayMs must be between 0 and 5000' });
  }
  try {
    const mergedSettings = { delayMs, ...SERVER_SETTINGS };
    const results = await analyzeMessages(messages, mergedSettings);
    res.json({ ok: true, results });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Save participant logs, including when the CSV exceeds 1 MB.
const OVERFLOW_PATH = 'logs/overflow_logs.csv';
const OVERFLOW_BRANCH = 'main';
const OVERFLOW_HEADER = 'survey1_id,condition,timestamp,chatlog';
const overflowGithub = octokit.rest || octokit;
let overflowSaveQueue = Promise.resolve();

async function readOverflowCsv() {
  let data;

  try {
    ({ data } = await overflowGithub.repos.getContent({
      owner: REPO_OWNER,
      repo: REPO_NAME,
      path: OVERFLOW_PATH,
      ref: OVERFLOW_BRANCH,
      headers: { accept: 'application/vnd.github.object+json' },
    }));
  } catch (error) {
    if (error.status === 404) {
      return { text: OVERFLOW_HEADER + '\n', sha: undefined };
    }
    throw error;
  }

  if (
    !data ||
    Array.isArray(data) ||
    data.type !== 'file' ||
    !data.sha ||
    !Number.isSafeInteger(data.size) ||
    data.size < 0
  ) {
    throw new Error('The overflow path is not a regular file. Save stopped.');
  }

  let file = data;

  // Above 1 MB, fetch the complete contents through the Git Blob API.
  if (
    file.encoding !== 'base64' ||
    (data.size > 0 && !file.content)
  ) {
    ({ data: file } = await overflowGithub.git.getBlob({
      owner: REPO_OWNER,
      repo: REPO_NAME,
      file_sha: data.sha,
      headers: { accept: 'application/vnd.github+json' },
    }));
  }

  if (file.encoding !== 'base64' || typeof file.content !== 'string') {
    throw new Error('GitHub did not return the complete CSV. Save stopped.');
  }

  const bytes = Buffer.from(file.content, 'base64');

  if (bytes.length !== data.size) {
    throw new Error('CSV size check failed. Save stopped to protect existing data.');
  }

  const text = bytes.toString('utf8');

  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    throw new Error('CSV is not valid UTF-8. Save stopped.');
  }

  if (!bytes.length) {
    return { text: OVERFLOW_HEADER + '\n', sha: data.sha };
  }

  const header = text
    .split('\n', 1)[0]
    .replace(/^\uFEFF/, '')
    .replace(/\r$/, '');

  if (header !== OVERFLOW_HEADER) {
    throw new Error('Unexpected CSV header. Save stopped to protect existing data.');
  }

  return {
    text: text.endsWith('\n') ? text : text + '\n',
    sha: data.sha,
  };
}

function retryableOverflowError(error) {
  const status = error.status;
  const detail = JSON.stringify(error.response?.data ?? error.message ?? '');
  const headers = error.response?.headers ?? {};

  return (
    [409, 429, 500, 502, 503, 504].includes(status) ||
    (status === 422 && /sha|already exists/i.test(detail)) ||
    (status === 403 && (
      headers['retry-after'] != null ||
      String(headers['x-ratelimit-remaining']) === '0'
    )) ||
    ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(
      error.code ?? error.cause?.code
    )
  );
}

async function appendOverflowRow(row) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const current = await readOverflowCsv();

      // Avoid duplicating this row if a successful write lost its response.
      if (current.text.includes('\n' + row)) {
        return { already_saved: true };
      }

      await overflowGithub.repos.createOrUpdateFileContents({
        owner: REPO_OWNER,
        repo: REPO_NAME,
        path: OVERFLOW_PATH,
        branch: OVERFLOW_BRANCH,
        message: 'Append PDN overflow log',
        content: Buffer.from(current.text + row, 'utf8').toString('base64'),
        ...(current.sha ? { sha: current.sha } : {}),
      });

      return { already_saved: false };
    } catch (error) {
      if (attempt === 5 || !retryableOverflowError(error)) {
        throw error;
      }

      const headers = error.response?.headers ?? {};
      const retryAfter = Number(headers['retry-after']);
      const resetAt = Number(headers['x-ratelimit-reset']) * 1000;
      const backoff =
        250 * (2 ** attempt) + Math.floor(Math.random() * 250);

      const waitMs = Math.max(
        backoff,
        Number.isFinite(retryAfter) ? retryAfter * 1000 : 0,
        String(headers['x-ratelimit-remaining']) === '0' &&
          Number.isFinite(resetAt)
          ? resetAt - Date.now()
          : 0
      );

      if (waitMs > 30000) throw error;

      await new Promise(resolve => setTimeout(resolve, waitMs));

      // The next attempt rereads the latest file and SHA.
    }
  }
}

app.post('/api/save-logs', async (req, res) => {
  const { survey1_id, condition, chatlog } = req.body ?? {};

  if (
    typeof survey1_id !== 'string' || !survey1_id.trim() ||
    typeof condition !== 'string' || !condition.trim() ||
    typeof chatlog !== 'string' || !chatlog.trim()
  ) {
    return res.status(400).json({
      ok: false,
      error: 'Missing or invalid survey1_id, condition, or chatlog',
    });
  }

  const csv = value => '"' + String(value).replace(/"/g, '""') + '"';

  const row = [
    survey1_id.trim(),
    condition.trim(),
    new Date().toISOString(),
    chatlog,
  ].map(csv).join(',') + '\n';

  // Process saves one at a time within this server process.
  const pendingSave = overflowSaveQueue.then(() => appendOverflowRow(row));

  // A failed request must not prevent subsequent saves.
  overflowSaveQueue = pendingSave.catch(() => {});

  try {
    const result = await pendingSave;

    return res.json({
      ok: true,
      path: OVERFLOW_PATH,
      ...result,
    });
  } catch (error) {
    console.error(
      'Overflow log save failed:',
      error.status ?? error.code,
      error.message
    );

    return res.status(503).json({
      ok: false,
      error: 'Log save failed. Please keep this page open.',
      details: error.message,
    });
  }
});

const server = http.createServer(app);
server.timeout = 300000; // 5 min — allows queued requests to wait without timing out

// Run standalone: node server.js
if (require.main === module) {
  server.listen(PORT, () =>
    console.log(`Toxic Language Detector → http://localhost:${PORT}`)
  );
}

module.exports = { server, PORT };
