
'use strict';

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

const CHANNEL_LINK =
    'https://whatsapp.com/channel/0029VbDoYph6GcGBMpqk5m1t';

const CHANNEL_INVITE_CODE = CHANNEL_LINK
    .split('/')
    .pop()
    .split('?')[0];

// --------------------------------------------------
// PHONE NUMBER
// --------------------------------------------------

function normalizePhone(phone) {
    return String(phone || '').replace(/\D/g, '');
}

// --------------------------------------------------
// ACCOUNT MANAGER
// --------------------------------------------------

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
            qrDataUrl: null,
            sessionDir: path.join(__dirname, 'sessions', phone),
            sessionSentFlag: path.join(
                __dirname,
                'sessions',
                phone,
                '.session_sent'
            ),
            stopAfterSession: false,
            postConnectStarted: false
        });
    }

    return accounts.get(phone);
}

// --------------------------------------------------
// CHANNEL FOLLOW
// --------------------------------------------------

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

        console.log(
            `[Channel:${phone}] Successfully followed MUFASER-X channel.`
        );

        return true;
    } catch (error) {
        console.error(
            `[Channel:${phone}] Auto-follow failed:`,
            error.stack || error.message
        );

        return false;
    }
}

// --------------------------------------------------
// SESSION FILES
// --------------------------------------------------

function collectSessionFiles(dir, baseDir = dir) {
    const files = [];

    if (!fs.existsSync(dir)) return files;

    for (const entry of fs.readdirSync(dir, {
        withFileTypes: true
    })) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            files.push(
                ...collectSessionFiles(fullPath, baseDir)
            );
        } else {
            if (entry.name === '.session_sent') continue;

            files.push({
                path: path.relative(baseDir, fullPath)
                    .replace(/\\/g, '/'),

                data: fs.readFileSync(fullPath).toString('base64')
            });
        }
    }

    return files;
}

function createSessionId(account) {
    const files = collectSessionFiles(account.sessionDir);

    if (!files.length) {
        throw new Error('No authentication files found.');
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

// --------------------------------------------------
// WAIT HELPER
// --------------------------------------------------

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
    });
}

// --------------------------------------------------
// SESSION GENERATOR
// --------------------------------------------------

async function handlePostConnect(sock, account, saveCreds) {
    try {
        console.log(
            `[Session:${account.phone}] Starting session generation...`
        );

        console.log(
            `[Session:${account.phone}] Waiting for credentials...`
        );

        // Allow WhatsApp credentials and keys to settle.
        await new Promise(resolve => setTimeout(resolve, 3000));

        // Explicitly save the latest credentials.
        await saveCreds();

        // Wait for authentication files to become available.
        const ready = await waitFor(() => {
            if (!fs.existsSync(account.sessionDir)) {
                return false;
            }

            return collectSessionFiles(account.sessionDir).length > 0;
        }, 20000, 500);

        if (!ready) {
            throw new Error(
                'Authentication files were not created in time.'
            );
        }

        const files = collectSessionFiles(account.sessionDir);

        console.log(
            `[Session:${account.phone}] Auth files found: ${files.length}`
        );

        const sessionId = createSessionId(account);

        console.log(
            `\n[Session:${account.phone}] SESSION ID GENERATED\n`
        );

        const selfJid = sock.user?.id;

        if (!selfJid) {
            throw new Error('WhatsApp user JID is unavailable.');
        }

        // Send the actual session ID.
        await sock.sendMessage(selfJid, {
            text: sessionId
        });

        await new Promise(resolve => setTimeout(resolve, 1200));

        const message =
            `╭━━〔 MUFASER-X SESSION 〕━━╮\n` +
            `✅ *SESSION ID*\n` +
            `GENERATED SUCCESSFULLY\n` +
            `▬▬▬▬▬▬▬▬\n` +
            `🧑‍💻 Deploy your bot on any panel.\n` +
            `╰━━━━━━━━━━━━━━╯`;

        await sock.sendMessage(selfJid, {
            text: message
        });

        fs.mkdirSync(account.sessionDir, {
            recursive: true
        });

        fs.writeFileSync(
            account.sessionSentFlag,
            new Date().toISOString(),
            'utf8'
        );

        console.log(
            `[Session:${account.phone}] Session ID sent successfully.`
        );

        return true;

    } catch (error) {
        console.error(
            `[Session:${account.phone}] Generation failed:`,
            error.stack || error.message
        );

        return false;
    }
}

// --------------------------------------------------
// CLEAR ACCOUNT SESSION
// --------------------------------------------------

function clearAccountSession(account) {
    if (!account) return;

    try {
        if (account.sock) {
            try {
                account.sock.end(undefined);
            } catch {}
        }
    } catch {}

    try {
        if (fs.existsSync(account.sessionDir)) {
            fs.rmSync(account.sessionDir, {
                recursive: true,
                force: true
            });
        }
    } catch (error) {
        console.error(
            `[Session:${account.phone}] Clear failed:`,
            error.message
        );
    }

    account.pairingCode = null;
    account.qrDataUrl = null;
    account.sock = null;
    account.status = 'session_not_found';
    account.isConnecting = false;
    account.stopAfterSession = false;
    account.postConnectStarted = false;
}

// --------------------------------------------------
// WHATSAPP CONNECTION
// --------------------------------------------------

async function connect(phoneNumber) {
    const phone = normalizePhone(phoneNumber);
    const account = getAccount(phone);

    if (!account || account.isConnecting) return;

    account.isConnecting = true;
    account.stopAfterSession = false;

    try {
        fs.mkdirSync(account.sessionDir, {
            recursive: true
        });

        const {
            state,
            saveCreds
        } = await useMultiFileAuthState(account.sessionDir);

        let version;

        try {
            const latest = await fetchLatestBaileysVersion();
            version = latest.version;

            console.log(
                `[Bot:${phone}] Using WhatsApp version: ${version.join('.')}`
            );
        } catch (error) {
            version = [2, 3000, 1017546695];

            console.log(
                `[Bot:${phone}] Using fallback WhatsApp version.`
            );
        }

        console.log(
            `[Bot:${phone}] Registered: ${state.creds.registered}`
        );

        const sock = makeWASocket({
            version,

            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(
                    state.keys,
                    logger
                )
            },

            browser: [
                'Ubuntu',
                'Chrome',
                '120.0.0.0'
            ],

            printQRInTerminal: false,
            logger
        });

        account.sock = sock;

        // Save credentials whenever Baileys updates them.
        sock.ev.on('creds.update', () => {
            saveCreds().catch(error => {
                console.error(
                    `[Session:${phone}] Credential save failed:`,
                    error.message
                );
            });
        });

        // --------------------------------------------------
        // CONNECTION EVENTS
        // --------------------------------------------------

        sock.ev.on('connection.update', async update => {
            const {
                connection,
                lastDisconnect,
                qr
            } = update;

            const statusCode =
                lastDisconnect?.error?.output?.statusCode;

            // QR CODE
            if (qr) {
                try {
                    account.qrDataUrl = await QRCode.toDataURL(
                        qr,
                        { width: 300 }
                    );

                    account.pairingCode = null;
                    account.status = 'qr_ready';

                    console.log(`[Bot:${phone}] QR ready.`);
                } catch (error) {
                    console.error(
                        `[Bot:${phone}] QR error:`,
                        error.message
                    );
                }
            }

            // WHATSAPP CONNECTED
            if (connection === 'open') {
                console.log(`[Bot:${phone}] WhatsApp connected.`);

                account.status = 'connected';
                account.isConnecting = false;

                // Prevent duplicate session generation.
                if (account.postConnectStarted) {
                    console.log(
                        `[Session:${phone}] Generation already started.`
                    );

                    return;
                }

                account.postConnectStarted = true;

                console.log(
                    `[Session:${phone}] Starting session generation...`
                );

                // Channel following must not block session generation.
                autoFollowChannel(sock, phone).catch(error => {
                    console.error(
                        `[Channel:${phone}] Error:`,
                        error.message
                    );
                });

                const sent = await handlePostConnect(
                    sock,
                    account,
                    saveCreds
                );

                if (sent) {
                    account.stopAfterSession = true;

                    console.log(
                        `[Bot:${phone}] Session captured successfully.`
                    );

                    console.log(
                        `[Bot:${phone}] Closing pairing socket.`
                    );

                    try {
                        sock.end(undefined);
                    } catch {}

                    account.sock = null;
                    account.status = 'session_ready';

                } else {
                    account.status = 'session_failed';
                    account.postConnectStarted = false;

                    console.error(
                        `[Session:${phone}] Session generation failed.`
                    );
                }
            }

            // CONNECTION CLOSED
            if (connection === 'close') {
                console.log(
                    `[Bot:${phone}] Connection closed.`
                );

                const error = lastDisconnect?.error;

                console.error(
                    `[Bot:${phone}] Disconnect details:`,
                    {
                        message: error?.message,
                        statusCode,
                        data: error?.data,
                        output: error?.output
                    }
                );

                account.sock = null;
                account.isConnecting = false;

                if (account.stopAfterSession) {
                    console.log(
                        `[Bot:${phone}] Pairing socket stopped intentionally.`
                    );

                    return;
                }

                if (
                    statusCode === DisconnectReason.loggedOut ||
                    statusCode === DisconnectReason.badSession
                ) {
                    console.log(
                        `[Bot:${phone}] Session invalid.`
                    );

                    clearAccountSession(account);
                    return;
                }

                account.status = 'disconnected';

                if (config.autoReconnect) {
                    setTimeout(() => {
                        const current = accounts.get(phone);

                        if (
                            current &&
                            current.status !== 'connected' &&
                            current.status !== 'session_ready' &&
                            !current.isConnecting
                        ) {
                            connect(phone).catch(error => {
                                console.error(
                                    `[Bot:${phone}] Reconnect failed:`,
                                    error.message
                                );
                            });
                        }
                    }, 5000);
                }
            }
        });

        // --------------------------------------------------
        // PAIRING CODE
        // --------------------------------------------------

        if (!state.creds.registered) {
            account.status = 'generating_code';

            await new Promise(resolve => {
                setTimeout(resolve, 1500);
            });

            console.log(
                `[Bot:${phone}] Requesting pairing code...`
            );

            const code = await sock.requestPairingCode(phone);

            const formatted =
                String(code)
                    .replace(/[^A-Za-z0-9]/g, '')
                    .match(/.{1,4}/g)
                    ?.join('-') || String(code);

            account.pairingCode = formatted;
            account.status = 'waiting_approval';

            console.log(
                `[Bot:${phone}] Pairing code: ${formatted}`
            );
        }

    } catch (error) {
        console.error(
            `[Bot:${phone}] Fatal error:`,
            error.stack || error.message
        );

        account.status = 'failed';
        account.sock = null;
        account.isConnecting = false;
    }
}

// --------------------------------------------------
// EXPRESS SERVER
// --------------------------------------------------

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(
    express.static(path.join(__dirname, 'public'))
);

app.get('/health', (req, res) => {
    res.send('MUFASER-X Private Pairing Server Running');
});

app.get('/', (req, res) => {
    res.sendFile(
        path.join(__dirname, 'public', 'index.html')
    );
});

app.get('/pair', (req, res) => {
    res.sendFile(
        path.join(__dirname, 'public', 'index.html')
    );
});

// --------------------------------------------------
// STATUS API
// --------------------------------------------------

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

// --------------------------------------------------
// CLEAR API
// --------------------------------------------------

app.post('/api/clear', (req, res) => {
    const clean = normalizePhone(req.body.phone);

    if (!clean) {
        return res.status(400).json({
            success: false,
            error: 'Phone required'
        });
    }

    const account = getAccount(clean);

    clearAccountSession(account);

    return res.json({
        success: true,
        message: 'Session cleared, ready to pair again'
    });
});

// --------------------------------------------------
// PAIRING API
// --------------------------------------------------

app.post('/api/pair', async (req, res) => {
    const clean = normalizePhone(req.body.phone);

    if (!clean || clean.length < 7) {
        return res.status(400).json({
            success: false,
            error: 'Valid number required'
        });
    }

    const account = getAccount(clean);

    if (
        account.status === 'session_ready' ||
        account.status === 'connected' ||
        fs.existsSync(account.sessionSentFlag)
    ) {
        console.log(
            `[Pair:${clean}] Clearing old session for re-pair...`
        );

        clearAccountSession(account);
    }

    if (account.status === 'connected') {
        return res.status(400).json({
            success: false,
            error: 'Already connected'
        });
    }

    if (
        account.pairingCode &&
        (
            account.status === 'waiting_approval' ||
            account.status === 'pairing_code_ready'
        )
    ) {
        return res.json({
            success: true,
            phone: clean,
            pairingCode: account.pairingCode,
            status: 'waiting_approval'
        });
    }

    if (account.isConnecting) {
        const existingCode = await waitFor(
            () => accounts.get(clean)?.pairingCode || null,
   