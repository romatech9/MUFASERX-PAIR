
/* ============================================================
   MUFASER-X — PAIRING + QR + SESSION ID SERVER
   ROMA-TECH 🇺🇬
   Pair WhatsApp -> Send SESSION_ID -> Stop
   ============================================================ */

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
const logger = pino({ level: 'silent' });

const CHANNEL_LINK =
    'https://whatsapp.com/channel/0029VbDoYph6GcGBMpqk5m1t';

const CHANNEL_INVITE_CODE = CHANNEL_LINK
    .split('/')
    .pop()
    .split('?')[0];

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

fs.mkdirSync(SESSION_DIR, { recursive: true });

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

function normalizePhone(phone) {
    return String(phone || '').replace(/\D/g, '');
}

function normalizeJid(jid) {
    if (!jid || typeof jid !== 'string') return '';
    const [user, server] = jid.split('@');
    return `${user.split(':')[0]}@${server}`;
}

function getAuthDir(phone) {
    return path.join(SESSION_DIR, phone);
}

function waitFor(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function autoFollowChannel(sock, phone) {
    try {
        const metadata = await sock.newsletterMetadata(
            'invite',
            CHANNEL_INVITE_CODE
        );

        if (!metadata?.id?.endsWith('@newsletter')) {
            console.log(`[Channel:${phone}] Channel not found.`);
            return false;
        }

        await sock.newsletterFollow(metadata.id);

        console.log(`[Channel:${phone}] Channel followed.`);
        return true;
    } catch (error) {
        console.log(
            `[Channel:${phone}] Follow skipped: ${error.message}`
        );
        return false;
    }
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

    if (!files.some(file => file.path === 'creds.json')) {
        throw new Error('Credentials file is missing.');
    }

    const payload = {
        format: 'MUFASER-X-SESSION',
        version: 1,
        phone,
        files
    };

    return 'MUFASER-X:~' +
        zlib.gzipSync(
            Buffer.from(JSON.stringify(payload))
        ).toString('base64');
}

async function sendSessionAndStop(sock, phone, authDir, saveCreds) {
    if (account.sessionSent) return;

    // Lock this connection against duplicate session generation.
    account.sessionSent = true;
    account.status = 'creating_session';

    try {
        // Save the latest authentication credentials before packaging.
        await saveCreds();
        await waitFor(2000);
        await saveCreds();

        const sessionId = createSessionId(phone, authDir);
        const selfJid = normalizeJid(sock.user?.id);

        if (!selfJid || !selfJid.includes('@')) {
            throw new Error('Could not determine the connected WhatsApp account.');
        }

        await sock.sendMessage(selfJid, {
            text: sessionId
        });

        await waitFor(1000);

        await sock.sendMessage(selfJid, {
            text:
                '╭━━〔 MUFASER-X SESSION 〕━━╮\n' +
                '┃ ✅ SESSION ID GENERATED\n' +
                '┃\n' +
                '┃ Your session has been sent above.\n' +
                '┃ Deploy your bot on your panel.\n' +
                '╰━━━━━━━━━━━━━━━━━━━━╯' 
        });

        account.status = 'completed';
        account.error = null;

        console.log(`✅ Session ID sent: ${phone}`);

        // Stop without logging out or deleting saved credentials.
        await waitFor(500);

        try {
            sock.end(undefined);
        } catch (_) {}

        account.sock = null;
        account.isConnecting = false;

    } catch (error) {
        account.sessionSent = false;
        account.status = 'error';
        account.error = error.message;

        console.error('[MUFASER-X] Session error:', error.message);

        try {
            sock.end(undefined);
        } catch (_) {}

        account.sock = null;
        account.isConnecting = false;
    }
}

async function startConnection(phone, mode) {
    phone = normalizePhone(phone);

    if (!phone || phone.length < 8 || phone.length > 15) {
        throw new Error(
            'Enter a valid phone number with country code, using digits only.'
        );
    }

    if (account.isConnecting) {
        if (account.phone === phone && account.mode === mode) {
            return account;
        }

        throw new Error(
            'Another pairing process is running. Wait for it to finish.'
        );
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

    try {
        const { state, saveCreds } =
            await useMultiFileAuthState(authDir);

        if (mode === 'pair' && state.creds.registered) {
            throw new Error(
                'This phone already has saved credentials. ' +
                'Use a fresh session folder before requesting a new pairing code.'
            );
        }

        // Use the latest version, with a fallback like your reference.
        let version;

        try {
            const latest = await fetchLatestBaileysVersion();
            version = latest.version;
            console.log('[MUFASER-X] Baileys version:', version.join('.'));
        } catch (error) {
            version = [2, 3000, 1017546695];
            console.log('[MUFASER-X] Using fallback WhatsApp version.');
        }

        const sock = makeWASocket({
            version,
            logger,
            printQRInTerminal: false,

            browser: ['Ubuntu', 'Chrome', '120.0.0.0'],

            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(
                    state.keys,
                    logger
                )
            },

            syncFullHistory: false,
            markOnlineOnConnect: true,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 30000,
            keepAliveIntervalMs: 25000,
            retryRequestDelayMs: 2000,
            fireInitQueries: false,
            emitOwnEvents: true,
            defaultCongestionControl: 1
        });

        account.sock = sock;

        // Persist authentication updates.
        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async update => {
            const { connection, qr, lastDisconnect } = update;

            if (account.sock !== sock) return;

            if (qr && mode === 'qr' && !account.sessionSent) {
                try {
                    account.qrDataUrl = await QRCode.toDataURL(qr);
                    account.status = 'waiting_for_qr';
                    account.error = null;
                } catch (error) {
                    account.status = 'error';
                    account.error = error.message;
                }
            }

            if (connection === 'connecting') {
                if (!account.sessionSent) {
                    account.status = 'connecting';
                }
            }

            if (connection === 'open') {
                if (account.sessionSent) return;

                account.status = 'connected';
                account.qrDataUrl = null;
                account.pairingCode = null;
                account.error = null;

                console.log(`✅ WhatsApp connected: ${phone}`);

                // Optional channel follow; failure will not block the session.
                await autoFollowChannel(sock, phone);

                await sendSessionAndStop(
                    sock,
                    phone,
                    authDir,
                    saveCreds
                );
            }

            if (connection === 'close' && !account.sessionSent) {
                const error = lastDisconnect?.error;
                const message = error?.message || 'Connection closed';

                account.status = 'disconnected';
                account.error = message;
                account.sock = null;
                account.isConnecting = false;

                console.log(`[MUFASER-X] Connection closed: ${message}`);
            }
        });

        if (mode === 'pair') {
            // Give the socket time to initialize before requesting a code.
            await waitFor(3000);

            if (account.sock !== sock || account.sessionSent) {
                return account;
            }

            // Correct check: inspect state.creds, not sock.authState.
            if (state.creds.registered) {
                throw new Error(
                    'This session is already registered. Use a fresh session folder.'
                );
            }

            const code = await sock.requestPairingCode(phone);

            if (account.sock === sock && !account.sessionSent) {
                account.pairingCode = code;
                account.status = 'waiting_for_pairing';

                console.log(
                    `[MUFASER-X] Pairing code generated for ${phone}.`
                );
            }
        }

        return account;

    } catch (error) {
        if (account.sock) {
            try {
                account.sock.end(undefined);
            } catch (_) {}
        }

        account.sock = null;
        account.isConnecting = false;
        account.status = 'error';
        account.error = error.message;

        throw error;
    }
}

// ============================================================
// WEBSITE
// ============================================================

function servePairingPage(req, res) {
    const file = path.join(__dirname, 'public', 'index.html');

    if (fs.existsSync(file)) {
        return res.sendFile(file);
    }

    res.status(404).send(
        'MUFASER-X pairing page not found: public/index.html'
    );
}

app.get('/', servePairingPage);
app.get('/pair', servePairingPage);

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        bot: 'MUFASER-X',
        service: 'Pairing + QR + Session ID'
    });
});

// ============================================================
// PAIRING CODE
// POST /api/pair { "phone": "2567XXXXXXXX" }
// ============================================================

app.post('/api/pair', async (req, res) => {
    try {
        const result = await startConnection(req.body.phone, 'pair');

        res.json({
            success: true,
            status: result.status,
            phone: result.phone,
            pairingCode: result.pairingCode,
            message: result.pairingCode
                ? 'Enter the code in WhatsApp.'
                : 'Pairing is initializing. Check status shortly.'
        });
    } catch (error) {
        res.status(400).json({
            success: false,
            status: 'error',
            error: error.message,
            message: error.message
        });
    }
});

// ============================================================
// QR CONNECTION
// POST /api/start-qr { "phone": "2567XXXXXXXX" }
// ============================================================

app.post('/api/start-qr', async (req, res) => {
    try {
        const result = await startConnection(req.body.phone, 'qr');

        res.json({
            success: true,
            status: result.status,
            phone: result.phone,
            qrDataUrl: result.qrDataUrl,
            qr: result.qrDataUrl,
            message: 'Wait for the QR code to appear.'
        });
    } catch (error) {
        res.status(400).json({
            success: false,
            status: 'error',
            error: error.message,
            message: error.message
        });
    }
});

// ============================================================
// GET QR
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
