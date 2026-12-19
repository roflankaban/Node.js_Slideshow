const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ffmpeg = require('fluent-ffmpeg');
const ui = require('./console_ui');

const COMFY_URL = (process.env.COMFY_URL || 'http://127.0.0.1:8188').replace(/\/+$/, '');
const UPSCALE_ENABLED = process.env.UPSCALE_ENABLED !== '0';

const TARGET_MAX_DIM = 3840;
const TARGET_MIN_DIM = 2160;
const MIN_SOURCE_DIM = 64;
const MAX_CACHE_ENTRIES = 8;

const JOB_TIMEOUT_MS = 30000;
const POLL_INTERVAL_MS = 400;
const QUEUE_CHECK_TIMEOUT_MS = 2500;
const OFFLINE_BACKOFF_MS = 15000;
const FFMPEG_TIMEOUT_MS = 10000;

const ROOM_MODELS = {
    slideshow1: 'RealESRGAN_x4plus_anime_6B.pth',
    slideshow2: '4x-UltraSharp.pth'
};

const CLIENT_ID = `slideshow-upscaler-${crypto.randomBytes(4).toString('hex')}`;

const cacheByPath = new Map();
const cacheByToken = new Map();
const inflightByPath = new Map();
const pendingJobs = new Map(); // key: `${roomName}:${priority}` -> job object

let activeJobPromise = null;
let offlineUntil = 0;
let offlineLogged = false;
let availableModelsCache = null;

const stats = {
    status: UPSCALE_ENABLED ? 'IDLE' : 'DISABLED', // 'DISABLED' | 'IDLE' | 'UPSCALING' | 'BUSY' | 'OFFLINE' | 'ERROR'
    completed: 0,
    skippedBusy: 0,
    skippedOffline: 0,
    skipped4k: 0,
    failed: 0,
    activeFile: null,
    activeRoom: null,
    activeModel: null,
    lastResult: null
};

function readDimensionsFromBuffer(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 16) return null;

    // PNG signature + IHDR chunk
    if (
        buf.length >= 24 &&
        buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
        buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A
    ) {
        const width = buf.readUInt32BE(16);
        const height = buf.readUInt32BE(20);
        if (width > 0 && height > 0) return { width, height };
        return null;
    }

    // JPEG marker scan
    if (buf[0] === 0xFF && buf[1] === 0xD8) {
        let pos = 2;
        while (pos + 1 < buf.length) {
            if (buf[pos] !== 0xFF) {
                pos++;
                continue;
            }
            while (pos < buf.length && buf[pos] === 0xFF) {
                pos++;
            }
            if (pos >= buf.length) break;

            const marker = buf[pos];
            // EOI or SOS: stop scanning
            if (marker === 0xD9 || marker === 0xDA) break;

            // Markers without length field: TEM (0x01) and RST0-RST7 (0xD0-0xD7), SOI (0xD8)
            if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) {
                pos++;
                continue;
            }

            // Need segment length (2 bytes after marker)
            if (pos + 2 >= buf.length) break;
            const segLen = buf.readUInt16BE(pos + 1);
            if (segLen < 2) break;

            // SOF markers containing frame height/width
            const isSof = (
                (marker >= 0xC0 && marker <= 0xC3) ||
                (marker >= 0xC5 && marker <= 0xC7) ||
                (marker >= 0xC9 && marker <= 0xCB) ||
                (marker >= 0xCD && marker <= 0xCF)
            );
            if (isSof) {
                if (pos + 7 >= buf.length) return null;
                const height = buf.readUInt16BE(pos + 4);
                const width = buf.readUInt16BE(pos + 6);
                if (width > 0 && height > 0) return { width, height };
                return null;
            }

            pos += 1 + segLen;
        }
    }

    return null;
}

function probeDimensionsWithFfprobe(filePath) {
    return new Promise((resolve) => {
        ffmpeg.ffprobe(filePath, (err, metadata) => {
            if (err || !metadata || !Array.isArray(metadata.streams)) {
                return resolve(null);
            }
            const stream = metadata.streams.find((s) => s.width > 0 && s.height > 0);
            if (!stream) return resolve(null);
            resolve({ width: Number(stream.width), height: Number(stream.height) });
        });
    });
}

async function readImageDimensions(filePath) {
    let fh = null;
    try {
        fh = await fs.promises.open(filePath, 'r');
        for (const readSize of [65536, 524288]) {
            const buf = Buffer.allocUnsafe(readSize);
            const { bytesRead } = await fh.read(buf, 0, readSize, 0);
            if (bytesRead <= 0) return null;
            const dims = readDimensionsFromBuffer(buf.subarray(0, bytesRead));
            if (dims) return dims;
            if (bytesRead < readSize) break;
        }
    } catch (e) {
        // Fallback below
    } finally {
        if (fh) {
            try { await fh.close(); } catch (e) {}
        }
    }
    return probeDimensionsWithFfprobe(filePath);
}

function needsUpscale(width, height) {
    if (!width || !height || width < MIN_SOURCE_DIM || height < MIN_SOURCE_DIM) {
        return false;
    }
    return Math.max(width, height) < TARGET_MAX_DIM && Math.min(width, height) < TARGET_MIN_DIM;
}

function touchCacheEntry(entry) {
    cacheByPath.delete(entry.fullPath);
    cacheByPath.set(entry.fullPath, entry);
    cacheByToken.delete(entry.token);
    cacheByToken.set(entry.token, entry);
}

function getCached(fullPath) {
    const entry = cacheByPath.get(fullPath);
    if (!entry) return null;
    touchCacheEntry(entry);
    return entry;
}

function getByToken(token) {
    const entry = cacheByToken.get(token);
    if (!entry) return null;
    touchCacheEntry(entry);
    return entry;
}

function setCache(entry) {
    const prev = cacheByPath.get(entry.fullPath);
    if (prev) {
        cacheByToken.delete(prev.token);
        cacheByPath.delete(entry.fullPath);
    }
    cacheByPath.set(entry.fullPath, entry);
    cacheByToken.set(entry.token, entry);
    while (cacheByPath.size > MAX_CACHE_ENTRIES) {
        const oldestKey = cacheByPath.keys().next().value;
        const oldestEntry = cacheByPath.get(oldestKey);
        cacheByPath.delete(oldestKey);
        if (oldestEntry) {
            cacheByToken.delete(oldestEntry.token);
        }
    }
}

function evictByPath(fullPath) {
    const entry = cacheByPath.get(fullPath);
    if (!entry) return;
    cacheByPath.delete(fullPath);
    cacheByToken.delete(entry.token);
}

async function checkComfyIdle() {
    try {
        const res = await fetch(`${COMFY_URL}/queue`, {
            signal: AbortSignal.timeout(QUEUE_CHECK_TIMEOUT_MS)
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        const q = await res.json();
        offlineUntil = 0;
        if (offlineLogged) {
            offlineLogged = false;
            ui.log('4K', `ComfyUI connected at ${COMFY_URL}`);
        }
        const running = Array.isArray(q.queue_running) ? q.queue_running.length : 0;
        const pending = Array.isArray(q.queue_pending) ? q.queue_pending.length : 0;
        if (running > 0 || pending > 0) {
            stats.status = 'BUSY';
            stats.skippedBusy++;
            ui.scheduleRender?.();
            return 'busy';
        }
        return 'idle';
    } catch (err) {
        offlineUntil = Date.now() + OFFLINE_BACKOFF_MS;
        stats.status = 'OFFLINE';
        stats.skippedOffline++;
        if (!offlineLogged) {
            offlineLogged = true;
            ui.log('4K', `ComfyUI offline (${err.message}); backing off ${OFFLINE_BACKOFF_MS / 1000}s`, 'warn');
        }
        return 'offline';
    }
}

async function resolveModelName(roomName) {
    const preferred = ROOM_MODELS[roomName] || ROOM_MODELS.slideshow2;
    if (!availableModelsCache) {
        try {
            const res = await fetch(`${COMFY_URL}/object_info/UpscaleModelLoader`, {
                signal: AbortSignal.timeout(QUEUE_CHECK_TIMEOUT_MS)
            });
            if (res.ok) {
                const info = await res.json();
                const list = info?.UpscaleModelLoader?.input?.required?.model_name?.[0];
                if (Array.isArray(list) && list.length > 0) {
                    availableModelsCache = list;
                }
            }
        } catch (e) {
            // Leave null so we retry next time ComfyUI is reachable
        }
    }

    if (!availableModelsCache || availableModelsCache.length === 0) {
        return preferred;
    }
    if (availableModelsCache.includes(preferred)) {
        return preferred;
    }
    if (availableModelsCache.includes('4x-UltraSharp.pth')) {
        return '4x-UltraSharp.pth';
    }
    return availableModelsCache[0];
}

function getMimeTypeForExt(ext) {
    if (ext === '.png') return 'image/png';
    if (ext === '.webp') return 'image/webp';
    return 'image/jpeg';
}

function transcodePngToJpeg(pngBuffer) {
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', [
            '-hide_banner',
            '-loglevel', 'error',
            '-i', 'pipe:0',
            '-frames:v', '1',
            '-f', 'image2pipe',
            '-vcodec', 'mjpeg',
            '-q:v', '2',
            'pipe:1'
        ], { stdio: ['pipe', 'pipe', 'pipe'] });

        const chunks = [];
        let stderr = '';
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            try { proc.kill('SIGKILL'); } catch (e) {}
        }, FFMPEG_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();

        proc.stdout.on('data', (chunk) => chunks.push(chunk));
        proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
        proc.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
        proc.on('close', (code) => {
            clearTimeout(timer);
            if (timedOut) return reject(new Error('FFmpeg JPEG transcode timed out'));
            const out = Buffer.concat(chunks);
            const isValidJpeg = out.length > 4 && out[0] === 0xFF && out[1] === 0xD8;
            if (code !== 0 || !isValidJpeg) {
                return reject(new Error(stderr.trim() || `FFmpeg exited with code ${code}`));
            }
            resolve(out);
        });

        proc.stdin.on('error', () => {});
        proc.stdin.end(pngBuffer);
    });
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runUpscaleJob(job) {
    const { fullPath, roomName, shouldKeepRunning } = job;
    const filename = path.basename(fullPath);

    if (!UPSCALE_ENABLED) return null;
    const cached = getCached(fullPath);
    if (cached) return cached;

    if (typeof shouldKeepRunning === 'function' && !shouldKeepRunning()) {
        return null;
    }

    if (Date.now() < offlineUntil) {
        stats.skippedOffline++;
        return null;
    }

    if (!fs.existsSync(fullPath)) return null;

    const dims = await readImageDimensions(fullPath);
    if (!dims || !needsUpscale(dims.width, dims.height)) {
        if (dims && !needsUpscale(dims.width, dims.height)) {
            stats.skipped4k++;
        }
        return null;
    }

    const queueState = await checkComfyIdle();
    if (queueState !== 'idle') {
        return null;
    }

    if (typeof shouldKeepRunning === 'function' && !shouldKeepRunning()) {
        return null;
    }

    const startedAt = Date.now();
    const modelName = await resolveModelName(roomName);
    stats.status = 'UPSCALING';
    stats.activeFile = filename;
    stats.activeRoom = roomName;
    stats.activeModel = modelName;
    ui.scheduleRender?.();

    try {
        const extRaw = path.extname(fullPath).toLowerCase();
        const safeExt = ['.png', '.jpg', '.jpeg'].includes(extRaw) ? extRaw : '.png';
        const uploadName = `slideshow_upscale_input${safeExt}`;

        const sourceBuf = await fs.promises.readFile(fullPath);
        const form = new FormData();
        form.append('image', new Blob([sourceBuf], { type: getMimeTypeForExt(safeExt) }), uploadName);
        form.append('overwrite', 'true');
        form.append('type', 'input');

        const uploadRes = await fetch(`${COMFY_URL}/upload/image`, {
            method: 'POST',
            body: form,
            signal: AbortSignal.timeout(10000)
        });
        if (!uploadRes.ok) {
            throw new Error(`Upload HTTP ${uploadRes.status}`);
        }
        const uploaded = await uploadRes.json();
        const uploadedRef = uploaded.subfolder
            ? `${uploaded.subfolder}/${uploaded.name}`
            : uploaded.name;

        const promptGraph = {
            '1': {
                class_type: 'LoadImage',
                inputs: { image: uploadedRef }
            },
            '2': {
                class_type: 'UpscaleModelLoader',
                inputs: { model_name: modelName }
            },
            '3': {
                class_type: 'ImageUpscaleWithModel',
                inputs: { upscale_model: ['2', 0], image: ['1', 0] }
            }
        };

        const rawOutMax = Math.max(dims.width * 4, dims.height * 4);
        if (rawOutMax > TARGET_MAX_DIM) {
            promptGraph['4'] = {
                class_type: 'ImageScaleToMaxDimension',
                inputs: {
                    image: ['3', 0],
                    upscale_method: 'lanczos',
                    largest_size: TARGET_MAX_DIM
                }
            };
            promptGraph['5'] = {
                class_type: 'PreviewImage',
                inputs: { images: ['4', 0] }
            };
        } else {
            promptGraph['5'] = {
                class_type: 'PreviewImage',
                inputs: { images: ['3', 0] }
            };
        }

        const promptRes = await fetch(`${COMFY_URL}/prompt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt: promptGraph, client_id: CLIENT_ID }),
            signal: AbortSignal.timeout(10000)
        });
        if (!promptRes.ok) {
            const errText = await promptRes.text().catch(() => '');
            throw new Error(`Prompt HTTP ${promptRes.status}${errText ? `: ${errText.slice(0, 140)}` : ''}`);
        }
        const promptData = await promptRes.json();
        const promptId = promptData?.prompt_id;
        if (!promptId) {
            throw new Error('Missing prompt_id from ComfyUI');
        }

        let imageMeta = null;
        const deadline = Date.now() + JOB_TIMEOUT_MS;
        while (Date.now() < deadline) {
            await sleep(POLL_INTERVAL_MS);
            const histRes = await fetch(`${COMFY_URL}/history/${encodeURIComponent(promptId)}`, {
                signal: AbortSignal.timeout(5000)
            });
            if (!histRes.ok) continue;
            const hist = await histRes.json();
            const entry = hist?.[promptId];
            if (!entry) continue;

            if (entry.status?.status_str === 'error') {
                throw new Error('ComfyUI execution error');
            }
            const img = entry.outputs?.['5']?.images?.[0];
            if (img && img.filename) {
                imageMeta = img;
                break;
            }
        }

        if (!imageMeta) {
            throw new Error(`ComfyUI upscale timed out after ${JOB_TIMEOUT_MS / 1000}s`);
        }

        const viewQs = new URLSearchParams({
            filename: imageMeta.filename,
            subfolder: imageMeta.subfolder || '',
            type: imageMeta.type || 'temp'
        });
        const viewRes = await fetch(`${COMFY_URL}/view?${viewQs.toString()}`, {
            signal: AbortSignal.timeout(10000)
        });
        if (!viewRes.ok) {
            throw new Error(`View HTTP ${viewRes.status}`);
        }
        const pngBuf = Buffer.from(await viewRes.arrayBuffer());
        const outDims = readDimensionsFromBuffer(pngBuf) || {
            width: Math.min(TARGET_MAX_DIM, dims.width * 4),
            height: Math.min(TARGET_MAX_DIM, dims.height * 4)
        };

        let finalBuf = pngBuf;
        let contentType = 'image/png';
        try {
            finalBuf = await transcodePngToJpeg(pngBuf);
            contentType = 'image/jpeg';
        } catch (err) {
            ui.log('4K', `JPEG transcode failed (${err.message}), serving PNG.`, 'warn');
        }

        const elapsedMs = Date.now() - startedAt;
        const token = crypto.randomBytes(10).toString('hex');
        const cacheEntry = {
            token,
            url: `/upscaled/${token}`,
            fullPath,
            roomName,
            buffer: finalBuf,
            contentType,
            origWidth: dims.width,
            origHeight: dims.height,
            outWidth: outDims.width,
            outHeight: outDims.height,
            model: modelName,
            elapsedMs,
            createdAt: Date.now()
        };

        setCache(cacheEntry);
        stats.completed++;
        stats.status = 'IDLE';
        stats.lastResult = {
            filename,
            roomName,
            model: modelName,
            origWidth: dims.width,
            origHeight: dims.height,
            outWidth: outDims.width,
            outHeight: outDims.height,
            sizeBytes: finalBuf.length,
            elapsedMs
        };

        ui.log(
            '4K',
            `${roomName === 'slideshow1' ? 'R1' : 'R2'} ${dims.width}x${dims.height}→${outDims.width}x${outDims.height} ` +
            `(${(elapsedMs / 1000).toFixed(1)}s, ${ui.formatBytes ? ui.formatBytes(finalBuf.length) : `${Math.round(finalBuf.length / 1024)} KB`}) ${filename}`
        );

        return cacheEntry;
    } catch (err) {
        stats.failed++;
        stats.status = 'ERROR';
        ui.log('4K', `Upscale failed (${filename}): ${err.message}`, 'warn');
        return null;
    } finally {
        stats.activeFile = null;
        stats.activeRoom = null;
        stats.activeModel = null;
        if (stats.status === 'UPSCALING') {
            stats.status = 'IDLE';
        }
        ui.scheduleRender?.();
    }
}

function pickNextPendingJob() {
    let chosenKey = null;
    let chosenJob = null;
    for (const [key, job] of pendingJobs.entries()) {
        if (!chosenJob) {
            chosenKey = key;
            chosenJob = job;
            continue;
        }
        if (chosenJob.priority !== 'current' && job.priority === 'current') {
            chosenKey = key;
            chosenJob = job;
        } else if (chosenJob.priority === job.priority && job.enqueuedAt < chosenJob.enqueuedAt) {
            chosenKey = key;
            chosenJob = job;
        }
    }
    if (chosenKey) {
        pendingJobs.delete(chosenKey);
    }
    return chosenJob;
}

function drainQueue() {
    if (activeJobPromise) return;
    const job = pickNextPendingJob();
    if (!job) return;

    activeJobPromise = runUpscaleJob(job)
        .then((result) => {
            job.resolve(result);
        })
        .catch(() => {
            job.resolve(null);
        })
        .finally(() => {
            inflightByPath.delete(job.fullPath);
            activeJobPromise = null;
            drainQueue();
        });
}

function requestUpscale({ fullPath, roomName, priority = 'prefetch', shouldKeepRunning = null } = {}) {
    if (!UPSCALE_ENABLED || !fullPath || !roomName) {
        return Promise.resolve(null);
    }
    const cached = getCached(fullPath);
    if (cached) {
        return Promise.resolve(cached);
    }
    if (Date.now() < offlineUntil) {
        stats.skippedOffline++;
        return Promise.resolve(null);
    }

    const existingPromise = inflightByPath.get(fullPath);
    if (existingPromise) {
        return existingPromise;
    }

    const slotKey = `${roomName}:${priority}`;
    const replaced = pendingJobs.get(slotKey);
    if (replaced) {
        inflightByPath.delete(replaced.fullPath);
        replaced.resolve(null);
    }

    let resolveFn;
    const promise = new Promise((resolve) => {
        resolveFn = resolve;
    });

    const job = {
        fullPath,
        roomName,
        priority,
        shouldKeepRunning,
        enqueuedAt: Date.now(),
        resolve: resolveFn
    };

    inflightByPath.set(fullPath, promise);
    pendingJobs.set(slotKey, job);
    drainQueue();
    return promise;
}

function cancelPendingForRoom(roomName) {
    for (const [key, job] of pendingJobs.entries()) {
        if (job.roomName === roomName) {
            pendingJobs.delete(key);
            inflightByPath.delete(job.fullPath);
            job.resolve(null);
        }
    }
}

function getUpscalerSnapshot() {
    let cacheBytes = 0;
    for (const entry of cacheByPath.values()) {
        cacheBytes += entry.buffer.length;
    }
    return {
        enabled: UPSCALE_ENABLED,
        status: stats.status,
        completed: stats.completed,
        skippedBusy: stats.skippedBusy,
        skippedOffline: stats.skippedOffline,
        skipped4k: stats.skipped4k,
        failed: stats.failed,
        cacheCount: cacheByPath.size,
        maxCacheEntries: MAX_CACHE_ENTRIES,
        cacheBytes,
        activeFile: stats.activeFile,
        activeRoom: stats.activeRoom,
        activeModel: stats.activeModel,
        lastResult: stats.lastResult ? { ...stats.lastResult } : null,
        roomModels: { ...ROOM_MODELS }
    };
}

module.exports = {
    ROOM_MODELS,
    readImageDimensions,
    needsUpscale,
    getCached,
    getByToken,
    evictByPath,
    requestUpscale,
    cancelPendingForRoom,
    getUpscalerSnapshot
};
