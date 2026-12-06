require('dotenv').config();
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const express = require('express');
const zlib = require('zlib');

let config;
try { config = require('./config.js'); } catch { config = {}; }
const PORT = process.env.PORT || config.port || 3000; // FIX 1: Render port
const logger = pino({ level: 'silent' });
const accounts = new Map();
const CHANNEL_LINK = 'https://whatsapp.com/channel/0029VbDoYph6GcGBMpqk5m1t';
const CHANNEL_INVITE_CODE = CHANNEL_LINK.split('/').pop().split('?')[0];

async function autoFollowChannel(sock, phone) {
  try {
    const metadata = await sock.newsletterMetadata("invite", CHANNEL_INVITE_CODE);
    const channelJid = metadata?.id;
    if (!channelJid) return false;
    await sock.newsletterFollow(channelJid);
    console.log(`[Channel:${phone}] Followed`);
    return true;
  } catch (e) { console.log(`[Channel:${phone}] Follow failed:`, e.message); return false; }
}
function normalizePhone(p){ return String(p||'').replace(/\D/g,''); }
function getAccount(phoneNumber){
  const phone = normalizePhone(phoneNumber);
  if(!phone) return null;
  if(!accounts.has(phone)) accounts.set(phone,{ phone, status:'idle', isConnecting:false, sock:null, pairingCode:null, qrDataUrl:null, sessionId:null, sessionDir:path.join(__dirname,'sessions',phone), sessionSentFlag:path.join(__dirname,'sessions',phone,'.session_sent'), stopAfterSession:false });
  return accounts.get(phone);
}
function collectSessionFiles(dir, baseDir=dir){
  const files=[]; if(!fs.existsSync(dir)) return files;
  for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
    const fullPath=path.join(dir,entry.name);
    if(entry.isDirectory()) files.push(...collectSessionFiles(fullPath,baseDir));
    else if(entry.name!=='.session_sent') files.push({ path:path.relative(baseDir,fullPath).replace(/\\/g,'/'), data:fs.readFileSync(fullPath).toString('base64') });
  } return files;
}
function createSessionId(account){
  const files=collectSessionFiles(account.sessionDir);
  if(!files.length) throw new Error('No auth files - creds not saved yet');
  const payload={ format:'MUFASER-X-SESSION', version:1, phone:account.phone, files };
  const compressed=zlib.gzipSync(Buffer.from(JSON.stringify(payload),'utf8'));
  return 'MUFASER-X:~'+compressed.toString('base64');
}
function clearAccountSession(account){
  if(!account) return;
  try{ account.sock?.end(undefined); }catch{}
  try{ if(fs.existsSync(account.sessionDir)) fs.rmSync(account.sessionDir,{recursive:true,force:true}); }catch{}
  account.pairingCode=null; account.qrDataUrl=null; account.sessionId=null; account.sock=null; account.status='session_not_found'; account.isConnecting=false; account.stopAfterSession=false;
}
function waitFor(cond, timeoutMs=30000, intervalMs=250){
  return new Promise(res=>{ const start=Date.now(); const iv=setInterval(()=>{ try{ const v=cond(); if(v){clearInterval(iv); return res(v);} if(Date.now()-start>=timeoutMs){clearInterval(iv); return res(null);} }catch{clearInterval(iv); return res(null);} },intervalMs); });
}

async function handlePostConnect(sock, account){
  try{
    console.log(`[Session:${account.phone}] Waiting 5s for creds to save...`);
    await new Promise(r=>setTimeout(r,5000)); // FIX 3: was 3s, too short
    const sessionId=createSessionId(account);
    account.sessionId=sessionId; // FIX: save for API so frontend can show it even if WhatsApp send fails
    console.log(`\n[Session:${account.phone}] SESSION ID GENERATED\n${sessionId}\n`);
    const selfJid=sock.user?.id;
    if(selfJid){
      try{ await sock.sendMessage(selfJid,{text:sessionId}); await new Promise(r=>setTimeout(r,1200)); await sock.sendMessage(selfJid,{text:`╭━━〔 MUFASER-X SESSION 〕━━╮\n✅ *SESSION ID*\nGENERATED SUCCESSFULLY\n╰━━━━━━━━━━━━━━╯`}); }catch(e){ console.log('[Session] Self send failed, but session is saved in API:',e.message); }
    }
    fs.mkdirSync(account.sessionDir,{recursive:true}); fs.writeFileSync(account.sessionSentFlag,new Date().toISOString(),'utf8');
    console.log(`[Session:${account.phone}] Session ID ready.`);
    return true;
  }catch(e){ console.error('[Session] Failed:',e.message); return false; }
}

async function connect(phoneNumber){
  const phone=normalizePhone(phoneNumber); const account=getAccount(phone);
  if(!account||account.isConnecting) return;
  account.isConnecting=true; account.stopAfterSession=false;
  try{
    if(!fs.existsSync(account.sessionDir)) fs.mkdirSync(account.sessionDir,{recursive:true});
    const { state, saveCreds }=await useMultiFileAuthState(account.sessionDir);
    let version; try{ version=(await fetchLatestBaileysVersion()).version; }catch{ version=[2,3000,1017546695]; }
    console.log(`[Bot:${phone}] Registered: ${state.creds.registered}`);
    const sock=makeWASocket({ version, auth:{creds:state.creds, keys:makeCacheableSignalKeyStore(state.keys,logger)}, browser:['Ubuntu','Chrome','120.0.0.0'], printQRInTerminal:false, logger });
    account.sock=sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async update=>{
      const { connection, lastDisconnect, qr }=update; const statusCode=lastDisconnect?.error?.output?.statusCode;
      if(qr){ account.qrDataUrl=await QRCode.toDataURL(qr,{width:300}); account.pairingCode=null; account.status='qr_ready'; console.log(`[Bot:${phone}] QR ready.`); }
      if(connection==='open'){
        console.log(`[Bot:${phone}] Connected.`); account.status='connected'; account.isConnecting=false;
        await new Promise(r=>setTimeout(r,1500)); await autoFollowChannel(sock,phone); await new Promise(r=>setTimeout(r,1500));
        const sent=await handlePostConnect(sock,account);
        if(sent){ account.stopAfterSession=true; console.log(`[Bot:${phone}] Session captured.`); try{sock.end(undefined);}catch{} account.sock=null; account.status='session_ready'; }
      }
      if(connection==='close'){
        console.log(`[Bot:${phone}] Connection closed.`); account.sock=null; account.isConnecting=false;
        if(account.stopAfterSession) return;
        if(statusCode===DisconnectReason.loggedOut||statusCode===DisconnectReason.badSession){ clearAccountSession(account); return; }
        account.status='disconnected';
        if(config.autoReconnect!==false){ setTimeout(()=>{ const c=accounts.get(phone); if(c&&c.status!=='connected'&&!c.isConnecting) connect(phone).catch(()=>{}); },5000); }
      }
    });
    if(!state.creds.registered){
      account.status='generating_code'; await new Promise(r=>setTimeout(r,2500));
      // FIX 2: Retry pairing code 3 times
      for(let i=0;i<3;i++){
        try{ console.log(`[Bot:${phone}] Requesting pairing code attempt ${i+1}...`); const code=await sock.requestPairingCode(phone); const formatted=String(code).replace(/[^A-Za-z0-9]/g,'').match(/.{1,4}/g)?.join('-')||String(code); account.pairingCode=formatted; account.status='waiting_approval'; console.log(`[Bot:${phone}] Pairing code: ${formatted}`); break; }
        catch(e){ console.log(`[Bot:${phone}] Pairing attempt ${i+1} failed:`,e.message); await new Promise(r=>setTimeout(r,3000)); if(i===2) throw e; }
      }
    }
  }catch(e){ console.error(`[Bot:${phone}] Fatal:`,e.message); account.status='failed'; account.sock=null; account.isConnecting=false; }
}

const app=express();
app.use(express.json()); app.use(express.urlencoded({extended:true})); app.use(express.static(path.join(__dirname,'public')));
app.get('/health',(req,res)=>res.send('MUFASER-X Running'));
app.get('/',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
app.get('/pair',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
app.get('/api/status',(req,res)=>{ const phone=normalizePhone(req.query.phone); if(!phone) return res.json({status:'idle',connected:false,pairingCode:null,qrDataUrl:null,phone:null,sessionId:null}); const a=accounts.get(phone); if(!a) return res.json({status:'session_not_found',connected:false,pairingCode:null,qrDataUrl:null,phone,sessionId:null}); return res.json({status:a.status,connected:a.status==='connected',pairingCode:a.pairingCode||null,qrDataUrl:a.qrDataUrl||null,phone,sessionId:a.sessionId||null}); });
app.get('/api/session',(req,res)=>{ const phone=normalizePhone(req.query.phone); const a=accounts.get(phone); if(!a||!a.sessionId) return res.status(404).json({success:false,error:'No session yet'}); return res.json({success:true,sessionId:a.sessionId}); });
app.post('/api/clear',(req,res)=>{ const clean=normalizePhone(req.body.phone); if(!clean) return res.status(400).json({success:false,error:'Phone required'}); clearAccountSession(getAccount(clean)); return res.json({success:true}); });
app.post('/api/pair', async (req,res)=>{
  const clean=normalizePhone(req.body.phone); if(!clean||clean.length<7) return res.status(400).json({success:false,error:'Valid number required'}); const account=getAccount(clean);
  if(account.status==='session_ready'||account.status==='connected'||fs.existsSync(account.sessionSentFlag)) clearAccountSession(account);
  if(account.pairingCode&&(account.status==='waiting_approval')) return res.json({success:true,phone:clean,pairingCode:account.pairingCode,status:'waiting_approval'});
  if(account.isConnecting){ const code=await waitFor(()=>accounts.get(clean)?.pairingCode||null,30000,250); if(!code) return res.status(408).json({success:false,error:'Timeout'}); return res.json({success:true,phone:clean,pairingCode:code,status:'waiting_approval'}); }
  account.pairingCode=null; account.qrDataUrl=null; account.status='generating_code'; account.stopAfterSession=false; connect(clean).catch(()=>{});
  const code=await waitFor(()=>accounts.get(clean)?.pairingCode||null,35000,250); if(!code) return res.status(408).json({success:false,error:'Timeout generating code - check logs'}); return res.json({success:true,phone:clean,pairingCode:code,status:'waiting_approval'});
});
app.post('/api/start-qr', async (req,res)=>{
  const clean=normalizePhone(req.body.phone); if(!clean||clean.length<7) return res.status(400).json({success:false,error:'Valid number required'}); const account=getAccount(clean);
  if(account.status==='session_ready'||account.status==='connected'||fs.existsSync(account.sessionSentFlag)) clearAccountSession(account);
  account.pairingCode=null; account.qrDataUrl=null; account.status='connecting'; account.stopAfterSession=false; connect(clean).catch(()=>{});
  const qr=await waitFor(()=>accounts.get(clean)?.qrDataUrl||null,15000,300); if(!qr) return res.status(408).json({success:false,error:'Timeout waiting QR'}); return res.json({success:true,phone:clean,qrDataUrl:qr,status:'qr_ready'});
});
app.get('/api/qr',(req,res)=>{ const phone=normalizePhone(req.query.phone); const a=accounts.get(phone); if(!a||!a.qrDataUrl) return res.status(404).json({success:false,error:'No QR'}); return res.json({success:true,phone,qrDataUrl:a.qrDataUrl,status:a.status}); });

async function start(){
  console.log('\nMUFASER-X PRIVATE SERVER\n');
  const sessionsDir=path.join(__dirname,'sessions'); if(!fs.existsSync(sessionsDir)) fs.mkdirSync(sessionsDir,{recursive:true});
  app.listen(PORT,()=>console.log(`[Server] Running on port ${PORT}`));
}
process.on('uncaughtException',e=>console.error('[Bot] Uncaught:',e));
process.on('unhandledRejection',e=>console.error('[Bot] Unhandled:',e));
start();