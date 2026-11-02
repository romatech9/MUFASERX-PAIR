require('dotenv').config();

module.exports = {
  botName: 'MUFASER-X',
  developer: 'ROMA-TECH',
  version: '1.0.0',
  port: process.env.PORT || 3000,
  ownerNumber: String(process.env.OWNER_NUMBER || '')
    .replace(/\D/g, ''),
  apiKey: process.env.PRIVATE_API_KEY || '',
  sessionPrefix: 'MUFASER-X:~',
  sessionsDir: './sessions',
  autoReconnect: true
};