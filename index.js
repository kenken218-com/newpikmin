// ==========================================
// 🚀 終極乾淨入口 (index.js) [全方位防斷線重連完整版]
// ==========================================
require('dotenv').config();
process.env.TZ = 'Asia/Hong_Kong'; // 👈 【修正 1】強制鎖定香港時區，確保 Cron 定時任務準確

const { default: makeWASocket, DisconnectReason, Browsers, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const { GoogleGenAI } = require('@google/genai');
const pino = require('pino');
const express = require('express');
const qrcode = require('qrcode');

const dbService = require('./dbService');
const { initDB, useMongoAuthState, loadHomeworkData, saveHomeworkData, backupHomeworkData } = dbService;

const { GROUPS } = require('./config');
const { handleIncomingMessage } = require('./messageHandler');
const { startCronJobs, startDeletionChecker } = require('./schedulerService');
const { startReminderChecker } = require('./reminderService');
const { initNightlyLearningJob, initAutoSpontaneousChatJob, logDailyCafeMessage } = require('./aiService');

const app = express();
const PORT = process.env.PORT || 3000;
let latestQR = '';
let isConnected = false;
let isConnecting = false;
let currentSock = null; // 👈 隨時指向最新活著的 WhatsApp 連線實例

// 🛡️ 確保背景任務只啟動一次
let isServicesStarted = false;

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || "" });

app.get('/', (req, res) => {
    if (latestQR) res.send(`<html><head><meta http-equiv="refresh" content="3"></head><body style="text-align: center; margin-top: 50px;"><h2>🌱 請掃描 QR Code</h2><img src="${latestQR}" style="width: 300px; height: 300px;" /></body></html>`);
    else if (isConnected) res.send('<h2>🌱 皮皮小管家運行中！</h2>');
    else res.send('<h2>⏳ Bot 初始化中...</h2>');
});

app.listen(PORT, () => console.log(`🌐 [Web Server] Port ${PORT}`));

async function connectToWhatsApp() {
    if (isConnecting) return;
    isConnecting = true;

    try {
        await initDB();
        const currentDb = dbService.db;

        // 🚀 建立資料庫索引
        if (currentDb && !isServicesStarted) {
            try {
                await currentDb.collection('reminders').createIndex({ remindAt: 1 });
                await currentDb.collection('scheduled_deletions').createIndex({ deleteAt: 1 });
                await currentDb.collection('cafe_daily_logs').createIndex({ date: 1 });
                // 順手為 bot_flags 建立索引（用於早安/晚安排程防重複）
                await currentDb.collection('bot_flags').createIndex({ _id: 1 });
                console.log('✅ [資料庫] 索引建立/確認完成！');
            } catch (e) {
                console.error('❌ 建立資料庫索引失敗:', e);
            }
        }

        const homeworkData = await loadHomeworkData();
        const authState = await useMongoAuthState(currentDb);

        // 🌐 動態取得最新 WhatsApp 版本號，避免因舊版號觸發 405
        let version;
        try {
            const latestInfo = await fetchLatestBaileysVersion();
            version = latestInfo.version;
            console.log(`📱 [WA Version] 使用版本: ${version.join('.')} | isLatest: ${latestInfo.isLatest}`);
        } catch (verErr) {
            console.warn('⚠️ 取得最新 WA 版本失敗，改用預設版本:', verErr.message);
        }

        const sock = makeWASocket({
            ...(version ? { version } : {}),
            logger: pino({ level: 'silent' }),
            auth: authState.state,
            browser: Browsers.macOS('Desktop'),
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 15000,
            markOnlineOnConnect: true,
            syncFullHistory: false
        });

        // 👈 每次建立連線，立刻更新 currentSock 指標
        currentSock = sock;
        isConnecting = false;

        // 🛡️ 傳入 getter 函式 (() => currentSock)，讓所有背景排程永遠取得最新連線
        if (!isServicesStarted) {
            startDeletionChecker(() => currentSock, currentDb, () => isConnected);

            // 👈 【修正 2】補上第三個參數 currentDb，讓早安排程可以抽籤防重複
            startCronJobs(() => currentSock, ai, currentDb);

            startReminderChecker(() => currentSock, currentDb, () => isConnected);
            initNightlyLearningJob(() => currentSock, currentDb, ai, () => isConnected);
            initAutoSpontaneousChatJob(() => currentSock, currentDb, ai);

            isServicesStarted = true;
            console.log('⚙️ [系統] 所有背景定時任務已啟動！');
        }

        sock.ev.on('creds.update', authState.saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, qr, lastDisconnect } = update;

            if (qr) {
                latestQR = await qrcode.toDataURL(qr);
            }

            if (connection === 'close') {
                isConnected = false;
                isConnecting = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

                console.warn(`⚠️ 連線中斷！狀態碼: ${statusCode}, 是否重連: ${shouldReconnect}`);

                if (statusCode === DisconnectReason.loggedOut) {
                    await authState.clearCreds();
                    latestQR = '';
                    console.error('❌ 帳號已被登出，已清除憑證，請重新掃碼！');
                    setTimeout(() => connectToWhatsApp(), 3000);
                } else if (shouldReconnect) {
                    // ⏳ 遇到 405 時拉長重連間隔，避免短時間高頻重連
                    const reconnectDelay = statusCode === 405 ? 20000 : 3000;
                    console.log(`🔄 將於 ${reconnectDelay / 1000} 秒後嘗試重新連線...`);
                    setTimeout(() => connectToWhatsApp(), reconnectDelay);
                }
            } else if (connection === 'open') {
                latestQR = '';
                isConnected = true;
                isConnecting = false;
                console.log('✅ 皮皮小管家已連線！');
            }
        });

        sock.ev.on('messages.upsert', async (event) => {
            if (event.type !== 'notify') return;
            for (const m of event.messages) {
                try {
                    if (!m.message || m.key.fromMe) continue;

                    const remoteJid = m.key.remoteJid;
                    const msgObj = m.message;
                    const messageContent = (msgObj.conversation || msgObj.extendedTextMessage?.text || msgObj.imageMessage?.caption || '').trim();
                    const senderName = m.pushName || '成員';

                    if (remoteJid && messageContent && remoteJid !== GROUPS.FLYER) {
                        // 👈 【修正 3】補上解析 senderJid 並傳入，確保夜間學習能拿到正確的 ID，同時排除 FLYER 群座標洗版
                        const senderJid = m.key.participant || remoteJid;
                        logDailyCafeMessage(currentDb, remoteJid, senderName, messageContent, senderJid)
                            .catch(e => console.error(e));
                    }

                    await handleIncomingMessage(sock, m, currentDb, ai, homeworkData, saveHomeworkData, backupHomeworkData);
                } catch (err) {
                    console.error('❌ 處理訊息時發生錯誤:', err);
                }
            }
        });

    } catch (err) {
        console.error('💥 [連線初始化嚴重錯誤]:', err);
        isConnecting = false;
        setTimeout(() => connectToWhatsApp(), 5000);
    }
}

connectToWhatsApp();
