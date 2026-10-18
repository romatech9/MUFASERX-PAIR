// ============================================================
// MUFASER-X — PAIRING + QR + SESSION ID SERVER
// ROMA-TECH 🇺🇬
// Pair WhatsApp -> Send SESSION_ID -> Stop
// ============================================================

require('dotenv').config();

const express = require('express');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const pino = require('pino');
const QRCode = require('qrcode');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
const SESSION_DIR = path.join(__dirname, 'sessions');

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

if (!fs.existsSync(SESSION_DIR)) {
  fs.mkdirSync(SESSION_DIR, { recursive: true });
}

let account = {
  sock: null,
  phone: '',
  status: 'idle',
  pairingCode: null,
  qrDataUrl: null,
  error: null,
  isConnecting: false,
  sessionSent: false,
  mode: null
};

const logger = pino({ level: 'silent' });

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function getAuthDir(phone) {
  return path.join(SESSION_DIR, phone);
}

function waitFor(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createSessionId(phone, authDir) {
  const files = [];

  for (const file of fs.readdirSync(authDir)) {
    const fullPath = path.join(authDir, file);

    if (!fs.statSync(fullPath).isFile()) continue;

    files.push({
      path: file,
      data: fs.readFileSync(fullPath).toString('base64')
    });
  }

  const payload = {
    format: 'MUFASER-X-SESSION',
    version: 1,
    phone,
    files
  };

  const compressed = zlib.gzipSync(
    Buffer.from(JSON.stringify(payload))
  );

  return 'MUFASER-X:~' + compressed.toString('base64');
}

async function sendSessionAndStop(sock, phone, authDir) {
  if (account.sessionSent) return;
  account.sessionSent = true;
  account.status = 'creating_session';

  try {
    // Give Baileys time to save the latest credentials.
    await waitFor(2500);

    const sessionId = createSessionId(phone, authDir);
    const selfJid = sock.user?.id;

    if (!selfJid) {
      throw new Error('WhatsApp connected, but the account JID was unavailable.');
    }

    await sock.sendMessage(selfJid, {
      text: sessionId
    });

    await waitFor(1000);

    await sock.sendMessage(selfJid, {
      text:
        '╭━━〔 MUFASER-X SESSION 〕━━╮\n' +

      '✅ *SESSION ID*\n' +
      'GENERATED SUCCESSFULLY\n' +
      '▬▬▬▬▬▬▬▬\n' +
      '🧑‍💻 deploy your bot on any pannle\n' +
      '╰━━━━━━━━━━━━━━╯'
    });

    account.status = 'completed';

    console.log('✅ Session ID sent to WhatsApp: ' + phone);

    // Stop the socket without logging out or deleting auth files.
    await waitFor(500);
    try {
      sock.end(undefined);
    } catch (_) {}

    account.sock = null;
    account.isConnecting = false;
  } catch (err) {
    account.sessionSent = false;
    account.status = 'error';
    account.error = err.message;

    console.error('Session generation failed:', err.message);

    try {
      sock.end(undefined);
    } catch (_) {}

    account.sock = null;
    account.isConnecting = false;
  }
}

async function startConnection(phone, mode) {
  phone = normalizePhone(phone);

  if (!phone || phone.length < 8) {
    throw new Error('Enter a valid phone number with country code.');
  }

  if (account.isConnecting) {
    if (account.phone === phone && account.mode === mode) {
      return account;
    }

    throw new Error('A pairing process is already running. Wait for it to finish.');
  }

  account = {
    sock: null,
    phone,
    status: 'connecting',
    pairingCode: null,
    qrDataUrl: null,
    error: null,
    isConnecting: true,
    sessionSent: false,
    mode
  };

  const authDir = getAuthDir(phone);
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    browser: ['MUFASER-X', 'Chrome', '1.0.0'],
    syncFullHistory: false,
    markOnlineOnConnect: false,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 25000,
    retryRequestDelayMs: 2000
  });

  account.sock = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async update => {
    const { connection, qr, lastDisconnect } = update;

    if (qr && mode === 'qr' && !account.sessionSent) {
      try {
        account.qrDataUrl = await QRCode.toDataURL(qr);
        account.status = 'waiting_for_qr';
      } catch (err) {
        account.error = err.message;
        account.status = 'error';
      }
    }

    if (connection === 'connecting') {
      if (!account.sessionSent) account.status = 'connecting';
    }

    if (connection === 'open') {
      account.status = 'connected';
      account.qrDataUrl = null;
      account.pairingCode = null;

      console.log('✅ WhatsApp connected: ' + phone);

      await sendSessionAndStop(sock, phone, authDir);
    }

    if (connection === 'close' && !account.sessionSent) {
      const error = lastDisconnect?.error;
      const message = error?.message || 'Connection closed';

      account.status = 'disconnected';
      account.error = message;
      account.sock = null;
      account.isConnecting = false;

      console.log('Connection closed:', message);
    }
  });

  if (mode === 'pair') {
    // Let the socket initialize before requesting the pairing code.
    await waitFor(1500);

    if (account.sock !== sock || account.sessionSent) {
      throw new Error('Pairing process stopped before the code was generated.');
    }

    if (sock.authState?.creds?.registered) {
      throw new Error(
        'This phone already has saved credentials. Use a fresh session folder or remove its old session before pairing again.'
      );
    }

    const code = await sock.requestPairingCode(phone);
    account.pairingCode = code;
    account.status = 'waiting_for_pairing';
  }

  return account;
}

// ============================================================
// WEB PAGES
// ============================================================

app.get('/', (req, res) => {
  const file = path.join(__dirname, 'public', 'index.html');

  if (fs.existsSync(file)) {
    return res.sendFile(file);
  }

  res.status(404).send('MUFASER-X pairing page not found: public/index.html');
});

app.get('/pair', (req, res) => {
  const file = path.join(__dirname, 'public', 'index.html');

  if (fs.existsSync(file)) {
    return res.sendFile(file);
  }

  res.status(404).send('MUFASER-X pairing page not found: public/index.html');
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    bot: 'MUFASER-X',
    service: 'Pairing + QR + Session ID'
  });
});

// ============================================================
// PAIRING CODE
// POST /api/pair  { "phone": "2567XXXXXXXX" }
// ============================================================

app.post('/api/pair', async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);

    if (!phone) {
      return res.status(400).json({
        success: false,
        status: 'error',
        error: 'Phone number is required.'
      });
    }

    const result = await startConnection(phone, 'pair');

    res.json({
      success: true,
      status: result.status,
      phone: result.phone,
      pairingCode: result.pairingCode,
      message: 'Enter this pairing code in WhatsApp.'
    });
  } catch (err) {
    account.error = err.message;
    account.status = 'error';
    account.isConnecting = false;

    res.status(500).json({
      success: false,
      status: 'error',
      error: err.message,
      message: err.message
    });
  }
});

// ============================================================
// QR CONNECTION
// POST /api/start-qr  { "phone": "2567XXXXXXXX" }
// ============================================================

app.post('/api/start-qr', async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);

    if (!phone) {
      return res.status(400).json({
        success: false,
        status: 'error',
        error: 'Phone number is required.'
      });
    }

    const result = await startConnection(phone, 'qr');

    res.json({
      success: true,
      status: result.status,
      phone: result.phone,
      qrDataUrl: result.qrDataUrl,
      qr: result.qrDataUrl,
      message: 'Wait for the QR code to appear.'
    });
  } catch (err) {
    account.error = err.message;
    account.status = 'error';
    account.isConnecting = false;

    res.status(500).json({
      success: false,
      status: 'error',
      error: err.message,
      message: err.message
    });
  }
});

// ============================================================
// GET QR IMAGE
// GET /api/qr?phone=2567XXXXXXXX
// ============================================================

app.get('/api/qr', (req, res) => {
  const phone = normalizePhone(req.query.phone);

  if (phone && phone !== account.phone) {
    return res.status(404).json({
      success: false,
      error: 'No QR session found for this phone.'
    });
  }

  if (!account.qrDataUrl) {
    return res.status(404).json({
      success: false,
      status: account.status,
      error: account.error || 'QR code is not ready yet.'
    });
  }

  res.json({
    success: true,
    status: account.status,
    phone: account.phone,
    qrDataUrl: account.qrDataUrl,
    qr: account.qrDataUrl
  });
});

// ============================================================
// STATUS
// GET /api/status
// GET /api/status?phone=2567XXXXXXXX
// ============================================================

app.get('/api/status', (req, res) => {
  const phone = normalizePhone(req.query.phone);

  if (phone && phone !== account.phone) {
    return res.json({
      success: true,
      status: 'idle',
      connected: false,
      phone,
      pairingCode: null,
      qrDataUrl: null,
      error: null
    });
  }

  res.json({
    success: true,
    status: account.status,
    connected: account.status === 'connected',
    phone: account.phone,
    pairingCode: account.pairingCode,
    qrDataUrl: account.qrDataUrl,
    qr: account.qrDataUrl,
    error: account.error,
    sessionSent: account.sessionSent
  });
});

// ============================================================
// SERVER
// ============================================================

app.listen(PORT, '0.0.0.0', () => {
  console.log(`
╭══════════════════════════════════════╮
┃          MUFASER-X PAIRING           ┃
┃       WHATSAPP SESSION SERVER        ┃
┃       ROMA-TECH 🇺🇬                  ┃
╰══════════════════════════════════════╯

🌐 Port: ${PORT}
📱 Pairing Code: Enabled
📷 QR Code: Enabled
🔐 Session ID: Enabled
🛑 Stops after sending the session
  `);
});