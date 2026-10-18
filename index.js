
/* ============================================================
   MUFASER-X — PAIRING + QR + SESSION ID SERVER
   ROMA-TECH 🇺🇬
   Pair WhatsApp -> Send SESSION_ID -> Stop
   ============================================================ */
require('dotenv').config();

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');

const pino = require('pino');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const express = require('express');
const zlib = require('zlib');

const config = require('./config.js');
const logger = pino({ level: 'silent' });
const accounts = new Map();

const PAIRING_REQUEST_TIMEOUT = 60000;
const PAIRING_HTTP_TIMEOUT = 90000;
const STUCK_ATTEMPT_TIMEOUT = 100000;
const CODE_MAX_AGE = 2 * 60 * 1000;

// ============================================================
// MUFASER-X CHANNEL CONFIGURATION
// ============================================================

const CHANNEL_LINK =
  'https://whatsapp.com/channel/0029VbDoYph6GcGBMpqk5m1t';

const CHANNEL_INVITE_CODE = CHANNEL_LINK
  .split('/')
  .pop()
  .split('?')[0];

async function autoFollowChannel(sock, phone) {
  try {
    console.log(`[Channel:${phone}] Resolving channel...`);

    const metadata = await sock.newsletterMetadata(
      'invite',
      CHANNEL_INVITE_CODE
    );

    const channelJid = metadata?.id;

    if (!channelJid || !channelJid.endsWith('@newsletter')) {
      console.log(`[Channel:${phone}] Could not resolve channel.`);
      return false;
    }

    await sock.newsletterFollow(channelJid);

    console.log(`[Channel:${phone}] Successfully followed channel.`);
    return true;
  } catch (error) {
    console.error(`[Channel:${phone}] Auto-follow failed:`, error.message);
    return false;
  }
}

// ============================================================
// ACCOUNT HELPERS
// ============================================================

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function getAccount(phoneNumber) {
  const phone = normalizePhone(phoneNumber);
  if (!phone) return null;

  if (!accounts.has(phone)) {
    accounts.set(phone, {
      phone,
      status: 'idle',
      isConnecting: false,
      sock: null,
      pairingCode: null,
      pairingCodeAt: 0,
      qrDataUrl: null,
      sessionDir: path.join(__dirname, 'sessions', phone),
      sessionSentFlag: path.join(
        __dirname, 'sessions', phone, '.session_sent'
      ),
      stopAfterSession: false,
      attemptId: 0,
      connectStartedAt: 0
    });
  }

  return accounts.get(phone);
}

function closeSocket(sock) {
  if (!sock) return;

  try {
    sock.end(undefined);
  } catch {}

  try {
    sock.ws?.close();
  } catch {}
}

function resetAttempt(account, status = 'idle') {
  if (!account) return;

  // Invalidate callbacks from the old connection.
  account.attemptId++;
  const oldSock = account.sock;

  account.sock = null;
  account.isConnecting = false;
  account.connectStartedAt = 0;
  account.pairingCode = null;
  account.pairingCodeAt = 0;
  account.qrDataUrl = null;
  account.stopAfterSession = false;
  account.status = status;

  closeSocket(oldSock);
}

function clearAccountSession(account) {
  if (!account) return;

  resetAttempt(account, 'session_not_found');

  try {
    if (fs.existsSync(account.sessionDir)) {
      fs.rmSync(account.sessionDir, {
        recursive: true,
        force: true
      });
    }
  } catch {}
}

// ============================================================
// SESSION FILES
// ============================================================

function collectSessionFiles(dir, baseDir = dir) {
  const files = [];

  if (!fs.existsSync(dir)) return files;

  for (const entry of fs.readdirSync(dir, {
    withFileTypes: true
  })) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      files.push(...collectSessionFiles(fullPath, baseDir));
    } else if (entry.name !== '.session_sent') {
      files.push({
        path: path.relative(baseDir, fullPath).replace(/\\/g, '/'),
        data: fs.readFileSync(fullPath).toString('base64')
      });
    }
  }

  return files;
}

function createSessionId(account) {
  const files = collectSessionFiles(account.sessionDir);

  if (!files.length) {
    throw new Error('No auth files');
  }

  const payload = {
    format: 'MUFASER-X-SESSION',
    version: 1,
    phone: account.phone,
    files
  };

  const compressed = zlib.gzipSync(
    Buffer.from(JSON.stringify(payload), 'utf8')
  );

  return 'MUFASER-X:~' + compressed.toString('base64');
}

// ============================================================
// WAIT HELPERS
// ============================================================

function waitFor(condition, timeoutMs = 30000, intervalMs = 250) {
  return new Promise(resolve => {
    const start = Date.now();

    const interval = setInterval(() => {
      try {
        const value = condition();

        if (value) {
          clearInterval(interval);
          return resolve(value);
        }

        if (Date.now() - start >= timeoutMs) {
          clearInterval(interval);
          return resolve(null);
        }
      } catch {
        clearInterval(interval);
        return resolve(null);
      }
    }, intervalMs);

    // Prevent a forgotten polling interval from keeping the process alive.
    interval.unref?.();
  });
}

function withTimeout(promise, timeoutMs, message) {
  let timer;

  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    })
  ]).finally(() => clearTimeout(timer));
}

// ============================================================
// SEND SESSION ID
// ============================================================

async function handlePostConnect(sock, account) {
  try {
    if (fs.existsSync(account.sessionSentFlag)) {
      return true;
    }

    console.log(`[Session:${account.phone}] Waiting for credentials...`);

    await new Promise(resolve => setTimeout(resolve, 3000));

    const sessionId = createSessionId(account);
    const selfJid = sock.user?.id;

    if (!selfJid) return false;

    console.log(
      `\n[Session:${account.phone}] SESSION ID GENERATED\n${sessionId}\n`
    );

    await sock.sendMessage(selfJid, { text: sessionId });

    await new Promise(resolve => setTimeout(resolve, 1200));

    const message =
      `╭━━〔 MUFASER-X SESSION 〕━━╮\n` +
      `✅ *SESSION ID*\n` +
      `GENERATED SUCCESSFULLY\n` +
      `▬▬▬▬▬▬▬▬\n` +
      `🧑‍💻 deploy your bot on any pannle\n` +
      `╰━━━━━━━━━━━━━━╯`;

    await sock.sendMessage(selfJid, { text: message });

    fs.mkdirSync(account.sessionDir, { recursive: true });

    fs.writeFileSync(
      account.sessionSentFlag,
      new Date().toISOString(),
      'utf8'
    );

    console.log(`[Session:${account.phone}] Session ID sent successfully.`);
    return true;
  } catch (error) {
    console.error('[Session] Failed:', error.message);
    return false;
  }
}

// ============================================================
// CONNECT WHATSAPP
// ============================================================

async function connect(phoneNumber) {
  const phone = normalizePhone(phoneNumber);
  const account = getAccount(phone);

  if (!account || account.isConnecting) return;

  account.isConnecting = true;
  account.connectStartedAt = Date.now();
  account.stopAfterSession = false;

  const attemptId = ++account.attemptId;

  const isCurrentAttempt = () =>
    account.attemptId === attemptId;

  let sock = null;

  try {
    fs.mkdirSync(account.sessionDir, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(account.sessionDir);

    if (!isCurrentAttempt()) return;

    let version;

    try {
      version = (await fetchLatestBaileysVersion()).version;
    } catch {
      version = [2, 3000, 1017546695];
    }

    if (!isCurrentAttempt()) return;

    console.log(`[Bot:${phone}] Registered: ${state.creds.registered}`);

    sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger)
      },
      browser: ['Ubuntu', 'Chrome', '120.0.0.0'],
      printQRInTerminal: false,
      logger,
      syncFullHistory: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    account.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async update => {
      if (!isCurrentAttempt()) return;

      const { connection, lastDisconnect, qr } = update;
      const statusCode = lastDisconnect?.error?.output?.statusCode;

      if (qr) {
        try {
          account.qrDataUrl = await QRCode.toDataURL(qr, {
            width: 300
          });

          if (!isCurrentAttempt()) return;

          account.pairingCode = null;
          account.pairingCodeAt = 0;
          account.status = 'qr_ready';

          console.log(`[Bot:${phone}] QR ready.`);
        } catch (error) {
          console.error(`[Bot:${phone}] QR error:`, error.message);
        }
      }

      if (connection === 'open') {
        if (!isCurrentAttempt()) return;

        console.log(`[Bot:${phone}] WhatsApp connected.`);

        account.status = 'connected';
        account.isConnecting = false;
        account.connectStartedAt = 0;

        try {
          await new Promise(resolve => setTimeout(resolve, 1500));

          if (!isCurrentAttempt()) return;

          await autoFollowChannel(sock, phone);

          if (!isCurrentAttempt()) return;

          await new Promise(resolve => setTimeout(resolve, 1500));

          if (!isCurrentAttempt()) return;

          const sent = await handlePostConnect(sock, account);

          if (!isCurrentAttempt()) return;

          if (sent) {
            account.stopAfterSession = true;

            console.log(
              `[Bot:${phone}] Session captured. Closing pairing socket.`
            );

            account.status = 'session_ready';
            account.sock = null;

            closeSocket(sock);
          }
        } catch (error) {
          console.error(`[Bot:${phone}] Post-connect error:`, error.message);
        }
      }

      if (connection === 'close') {
        if (!isCurrentAttempt()) return;

        console.log(`[Bot:${phone}] Connection closed.`);

        account.sock = null;
        account.isConnecting = false;
        account.connectStartedAt = 0;

        if (account.stopAfterSession) {
          account.status = 'session_ready';
          console.log(`[Bot:${phone}] Pairing socket stopped intentionally.`);
          return;
        }

        if (
          statusCode === DisconnectReason.loggedOut ||
          statusCode === DisconnectReason.badSession
        ) {
          clearAccountSession(account);
          return;
        }

        account.status = 'disconnected';

        // Do not automatically reconnect while waiting for pairing approval.
        // A fresh website request can start a new pairing attempt.
      }
    });

    if (!state.creds.registered) {
      account.status = 'generating_code';

      // Allow the socket a moment to initialize.
      await new Promise(resolve => setTimeout(resolve, 1500));

      if (!isCurrentAttempt()) return;

      console.log(`[Bot:${phone}] Requesting pairing code...`);

      const code = await withTimeout(
        sock.requestPairingCode(phone),
        PAIRING_REQUEST_TIMEOUT,
        'Pairing code request timed out'
      );

      // Ignore results from an attempt that has already been replaced.
      if (!isCurrentAttempt()) {
        closeSocket(sock);
        return;
      }

      const formatted =
        String(code)
          .replace(/[^A-Za-z0-9]/g, '')
          .match(/.{1,4}/g)
          ?.join('-') || String(code);

      account.pairingCode = formatted;
      account.pairingCodeAt = Date.now();
      account.status = 'waiting_approval';

      console.log(`[Bot:${phone}] Pairing code: ${formatted}`);
    }
  } catch (error) {
    console.error(`[Bot:${phone}] Connection error:`, error.message);

    if (isCurrentAttempt()) {
      account.sock = null;
      account.isConnecting = false;
      account.connectStartedAt = 0;
      account.pairingCode = null;
      account.pairingCodeAt = 0;
      account.status = 'failed';
      closeSocket(sock);
    }
  }
}

// ============================================================
// EXPRESS SERVER
// ============================================================

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
  res.send('MUFASER-X Private Pairing Server Running');
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/pair', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/api/status', (req, res) => {
  const phone = normalizePhone(req.query.phone);

  if (!phone) {
    return res.json({
      status: 'idle',
      connected: false,
      pairingCode: null,
      qrDataUrl: null,
      phone: null
    });
  }

  const account = accounts.get(phone);

  if (!account) {
    return res.json({
      status: 'session_not_found',
      connected: false,
      pairingCode: null,
      qrDataUrl: null,
      phone
    });
  }

  return res.json({
    status: account.status,
    connected: account.status === 'connected',
    pairingCode: account.pairingCode || null,
    qrDataUrl: account.qrDataUrl || null,
    phone
  });
});

// ============================================================
// PAIRING ENDPOINT
// ============================================================

app.post('/api/pair', async (req, res) => {
  const clean = normalizePhone(req.body.phone);

  if (!clean || clean.length < 7) {
    return res.status(400).json({
      success: false,
      error: 'Valid number required'
    });
  }

  const account = getAccount(clean);

  if (account.status === 'connected') {
    return res.status(400).json({
      success: false,
      error: 'Already connected'
    });
  }

  const codeAge = Date.now() - (account.pairingCodeAt || 0);

  // Reuse a recently generated code.
  if (
    account.pairingCode &&
    codeAge < CODE_MAX_AGE &&
    account.status === 'waiting_approval'
  ) {
    return res.json({
      success: true,
      phone: clean,
      pairingCode: account.pairingCode,
      status: 'waiting_approval'
    });
  }

  // Recover automatically from a stuck connection attempt.
  if (
    account.isConnecting &&
    !account.pairingCode &&
    account.connectStartedAt &&
    Date.now() - account.connectStartedAt > STUCK_ATTEMPT_TIMEOUT
  ) {
    console.log(`[Bot:${clean}] Stuck attempt detected. Resetting it.`);
    resetAttempt(account, 'idle');
  }

  // An old pairing code should not block a new request.
  if (
    account.pairingCode &&
    codeAge >= CODE_MAX_AGE
  ) {
    console.log(`[Bot:${clean}] Old pairing code expired. Starting fresh.`);
    resetAttempt(account, 'idle');
  }

  if (account.isConnecting) {
    const existingCode = await waitFor(() => {
      const current = accounts.get(clean);
      if (!current?.pairingCode) return null;

      if (
        Date.now() - (current.pairingCodeAt || 0) >= CODE_MAX_AGE
      ) {
        return null;
      }

      return current.pairingCode;
    }, PAIRING_HTTP_TIMEOUT, 250);

    if (!existingCode) {
      return res.status(408).json({
        success: false,
        error: 'Pairing is taking too long. Please press Pair again.'
      });
    }

    return res.json({
      success: true,
      phone: clean,
      pairingCode: existingCode,
      status: 'waiting_approval'
    });
  }

  account.pairingCode = null;
  account.pairingCodeAt = 0;
  account.qrDataUrl = null;
  account.status = 'generating_code';
  account.stopAfterSession = false;

  connect(clean).catch(error => {
    console.error(`[Bot:${clean}] Start error:`, error.message);
  });

  const code = await waitFor(() => {
    const current = accounts.get(clean);

    if (!current?.pairingCode) return null;

    if (
      Date.now() - (current.pairingCodeAt || 0) >= CODE_MAX_AGE
    ) {
      return null;
    }

    return current.pairingCode;
  }, PAIRING_HTTP_TIMEOUT, 250);

  if (!code) {
    const current = accounts.get(clean);

    // Clean up a failed/stuck attempt so the next request can retry.
    if (
      current &&
      current.status !== 'connected' &&
      current.status !== 'session_ready'
    ) {
      resetAttempt(current, 'failed');
    }

    return res.status(408).json({
      success: false,
      error: 'Timeout generating code. Press Pair again to retry.'
    });
  }

  return res.json({
    success: true,
    phone: clean,
    pairingCode: code,
    status: 'waiting_approval'
  });
});

// ============================================================
// QR ENDPOINT
// ============================================================

app.post('/api/start-qr', async (req, res) => {
  const clean = normalizePhone(req.body.phone);

  if (!clean || clean.length < 7) {
    return res.status(400).json({
      success: false,
      error: 'Valid number required'
    });
  }

  const account = getAccount(clean);

  if (account.status === 'connected') {
    return res.status(400).json({
      success: false,
      error: 'Already connected'
    });
  }

  // Replace any incomplete attempt before starting QR mode.
  resetAttempt(account, 'connecting');

  connect(clean).catch(error => {
    console.error(`[Bot:${clean}] QR start error:`, error.message);
  });

  const qr = await waitFor(
    () => accounts.get(clean)?.qrDataUrl || null,
    30000,
    300
  );

  if (!qr) {
    const current = accounts.get(clean);

    if (current && current.status !== 'connected') {
      resetAttempt(current, 'failed');
    }

    return res.status(408).json({
      success: false,
      error: 'Timeout waiting for QR. Please try again.'
    });
  }

  return res.json({
    success: true,
    phone: clean,
    qrDataUrl: qr,
    status: 'qr_ready'
  });
});

app.get('/api/qr', (req, res) => {
  const phone = normalizePhone(req.query.phone);
  const account = accounts.get(phone);

  if (!account || !account.qrDataUrl) {
    return res.status(404).json({
      success: false,
      error: 'No QR'
    });
  }

  return res.json({
    success: true,
    phone,
    qrDataUrl: account.qrDataUrl,
    status: account.status
  });
});

// ============================================================
// START SERVER
// ============================================================

async function start() {
  console.log('\nMUFASER-X PRIVATE SERVER — PAIRING + AUTO-FOLLOW\n');

  const sessionsDir = path.join(__dirname, 'sessions');

  if (!fs.existsSync(sessionsDir)) {
    fs.mkdirSync(sessionsDir, { recursive: true });
  }

  app.listen(config.port, () => {
    console.log(`[Server] Running on port ${config.port}`);
  });
}

process.on('uncaughtException', error => {
  console.error('[Bot] Uncaught:', error);
});

process.on('unhandledRejection', error => {
  console.error('[Bot] Unhandled:', error);
});

start();
