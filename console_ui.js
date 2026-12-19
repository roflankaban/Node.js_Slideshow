const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

const C = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    magenta: '\x1b[35m',
    cyan: '\x1b[36m',
    white: '\x1b[37m',
    gray: '\x1b[90m',
    brightRed: '\x1b[91m',
    brightGreen: '\x1b[92m',
    brightYellow: '\x1b[93m',
    brightMagenta: '\x1b[95m',
    brightCyan: '\x1b[96m'
};

const MAX_LOG_ENTRIES = 40;
const MIN_WIDTH = 74;
const MAX_WIDTH = 112;

const state = {
    started: false,
    isTty: false,
    port: 5000,
    startedAt: Date.now(),
    serverStatus: 'STARTING',
    dirsOk: 0,
    dirsTotal: 0,
    getRoomsSnapshot: () => [],
    getLoginBgSnapshot: null,
    getUpscalerSnapshot: null,
    logs: [],
    refreshTimer: null,
    renderThrottleTimer: null,
    cleanupBound: false
};

function stripAnsi(str) {
    return String(str).replace(ANSI_REGEX, '');
}

function visibleLen(str) {
    return stripAnsi(str).length;
}

function truncateVisible(str, maxLen) {
    if (maxLen <= 0) return '';
    if (visibleLen(str) <= maxLen) return str;

    const targetLen = maxLen > 3 ? maxLen - 3 : maxLen;
    let out = '';
    let count = 0;
    let i = 0;
    const raw = String(str);

    while (i < raw.length && count < targetLen) {
        if (raw[i] === '\x1b' && raw[i + 1] === '[') {
            const mIdx = raw.indexOf('m', i);
            if (mIdx !== -1) {
                out += raw.slice(i, mIdx + 1);
                i = mIdx + 1;
                continue;
            }
        }
        out += raw[i];
        count++;
        i++;
    }

    return out + C.reset + (maxLen > 3 ? '...' : '');
}

function padRow(content, innerWidth, borderColor = C.gray) {
    const usable = Math.max(10, innerWidth - 4);
    const trimmed = truncateVisible(content, usable);
    const pad = Math.max(0, usable - visibleLen(trimmed));
    return `${borderColor}║${C.reset}  ${trimmed}${' '.repeat(pad)}  ${borderColor}║${C.reset}`;
}

function sectionBorder(left, fill, right, innerWidth, title = '', borderColor = C.gray, titleColor = C.white) {
    if (!title) {
        return `${borderColor}${left}${fill.repeat(innerWidth)}${right}${C.reset}`;
    }
    const label = ` ${title} `;
    const labelLen = label.length;
    const leftDashes = 2;
    const rightDashes = Math.max(1, innerWidth - leftDashes - labelLen);
    return (
        `${borderColor}${left}${fill.repeat(leftDashes)}${C.reset}` +
        `${titleColor}${C.bold}${label}${C.reset}` +
        `${borderColor}${fill.repeat(rightDashes)}${right}${C.reset}`
    );
}

function progressBar(ratio, width, fillColor = C.cyan) {
    const safeRatio = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
    const filled = Math.round(safeRatio * width);
    const empty = Math.max(0, width - filled);
    return `${C.gray}[${fillColor}${'█'.repeat(filled)}${C.gray}${'░'.repeat(empty)}]${C.reset}`;
}

function formatClock(ms) {
    const totalSec = Math.floor(Math.max(0, ms) / 1000);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    if (hrs > 0) {
        return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatNumber(n) {
    return Number(n || 0).toLocaleString('en-US');
}

function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

function formatTimestamp(date = new Date()) {
    return [
        String(date.getHours()).padStart(2, '0'),
        String(date.getMinutes()).padStart(2, '0'),
        String(date.getSeconds()).padStart(2, '0')
    ].join(':');
}

function getRoomAccent(room) {
    if (room.accent === 'red') return C.brightRed;
    if (room.accent === 'magenta') return C.brightMagenta;
    return C.brightCyan;
}

function renderRoomRows(room, innerWidth) {
    const accent = getRoomAccent(room);
    const rows = [];

    let statusBadge;
    if (room.status === 'SCANNING') {
        statusBadge = `${C.brightYellow}◌ SCANNING${C.reset}`;
    } else if (room.status === 'PLAYING') {
        statusBadge = `${C.brightGreen}● PLAYING${C.reset}`;
    } else {
        statusBadge = `${C.gray}○ PAUSED${C.reset}`;
    }

    const nextLabel = room.nextCategory === 'photo' ? 'Photo' : 'Video/GIF';
    const timerSec = Math.round((room.imageDuration || 30000) / 1000);
    const line1 =
        `Status: ${statusBadge}   ` +
        `Viewers: ${C.bold}${room.viewers}${C.reset}   ` +
        `Timer: ${C.bold}${timerSec}s${C.reset}   ` +
        `Next: ${accent}${nextLabel}${C.reset}`;
    rows.push(padRow(line1, innerWidth));

    const total = room.totalFiles || 0;
    const played = room.playedCount || 0;
    const pct = total > 0 ? played / total : 0;
    const barWidth = innerWidth >= 90 ? 28 : 20;
    const line2 =
        `Queue:  ${progressBar(pct, barWidth, accent)} ` +
        `${C.bold}${(pct * 100).toFixed(1).padStart(5)}%${C.reset}  ` +
        `${C.dim}(${formatNumber(played)} / ${formatNumber(total)} played)${C.reset}`;
    rows.push(padRow(line2, innerWidth));

    const line3 =
        `Media:  Photos ${C.bold}${formatNumber(room.totalPhotos)}${C.reset}  |  ` +
        `Videos/GIFs ${C.bold}${formatNumber(room.totalVideoGifs)}${C.reset}  |  ` +
        `Unplayed ${C.bold}${formatNumber(room.unplayedCount)}${C.reset}`;
    rows.push(padRow(line3, innerWidth));

    if (room.currentMedia && room.status === 'PLAYING') {
        const cm = room.currentMedia;
        const typeTag = cm.category === 'photo' ? 'PHOTO' : (cm.mediaType === 'video' ? 'VIDEO' : 'GIF');
        const badge4k = cm.isUpscaled ? ` ${C.brightCyan}[4K]${C.reset}` : '';
        const elapsed = Math.min(cm.effectiveDuration || 0, Math.max(0, Date.now() - (cm.startTime || Date.now())));
        const dur = cm.effectiveDuration || 0;
        const mediaRatio = dur > 0 ? elapsed / dur : 0;
        const miniBar = progressBar(mediaRatio, 10, accent);
        const timing = `${formatClock(elapsed)}/${formatClock(dur)}`;
        const sizeStr = cm.size > 0 ? ` (${formatBytes(cm.size)})` : '';
        const rightSide = `${sizeStr}  ${timing} ${miniBar}`;
        const maxNameLen = Math.max(12, (innerWidth - 4) - visibleLen(`Now:    [${typeTag}]`) - (cm.isUpscaled ? 5 : 0) - 1 - visibleLen(rightSide));
        const safeName = truncateVisible(cm.filename || 'unknown', maxNameLen);
        const line4 =
            `Now:    ${accent}[${typeTag}]${C.reset}${badge4k} ${safeName}` +
            `${C.dim}${sizeStr}${C.reset}  ${timing} ${miniBar}`;
        rows.push(padRow(line4, innerWidth));
    } else {
        rows.push(padRow(`Now:    ${C.dim}Waiting for viewers...${C.reset}`, innerWidth));
    }

    return rows;
}

function renderLoginBgRows(loginBg, innerWidth) {
    if (!loginBg) {
        return [padRow(`Status: ${C.dim}Initializing...${C.reset}`, innerWidth)];
    }
    const badge = loginBg.loginViewers > 0
        ? `${C.brightGreen}● ACTIVE${C.reset}`
        : `${C.gray}○ IDLE${C.reset}`;
    const sourceText = loginBg.syncingWithRoom1 ? 'Room 1 Live Mirror' : 'Room 1 Random';
    const activeName = loginBg.activeFilename
        ? `${C.white}${truncateVisible(loginBg.activeFilename, Math.max(16, innerWidth - 20))}${C.reset}`
        : `${C.dim}None${C.reset}`;

    const line1 =
        `Status: ${badge}   ` +
        `Login Viewers: ${C.bold}${loginBg.loginViewers}${C.reset}   ` +
        `Source: ${C.cyan}${sourceText}${C.reset}`;
    const line2 = `Active: ${activeName}`;

    return [
        padRow(line1, innerWidth),
        padRow(line2, innerWidth)
    ];
}
function renderUpscalerRows(snap, innerWidth) {
    if (!snap) {
        return [padRow(`Status: ${C.dim}Initializing...${C.reset}`, innerWidth)];
    }

    let badge;
    if (!snap.enabled || snap.status === 'DISABLED') {
        badge = `${C.gray}○ DISABLED${C.reset}`;
    } else if (snap.status === 'UPSCALING') {
        badge = `${C.brightCyan}● UPSCALING${C.reset}`;
    } else if (snap.status === 'BUSY') {
        badge = `${C.brightYellow}◌ BUSY${C.reset}`;
    } else if (snap.status === 'OFFLINE') {
        badge = `${C.gray}○ OFFLINE${C.reset}`;
    } else if (snap.status === 'ERROR') {
        badge = `${C.brightRed}● ERROR${C.reset}`;
    } else {
        badge = `${C.brightGreen}● IDLE${C.reset}`;
    }

    const r1Model = (snap.roomModels && snap.roomModels.slideshow1) ? snap.roomModels.slideshow1.replace(/\.(pth|safetensors)$/i, '') : 'anime';
    const r2Model = (snap.roomModels && snap.roomModels.slideshow2) ? snap.roomModels.slideshow2.replace(/\.(pth|safetensors)$/i, '') : 'photo';
    const line1 =
        `Status: ${badge}   ` +
        `RAM: ${C.bold}${snap.cacheCount}/${snap.maxCacheEntries}${C.reset} (${formatBytes(snap.cacheBytes)})   ` +
        `Done: ${C.bold}${snap.completed}${C.reset}  ` +
        `${C.dim}Skip(B:${snap.skippedBusy}/O:${snap.skippedOffline}/4K:${snap.skipped4k})${C.reset}`;

    let line2;
    if (snap.status === 'UPSCALING' && snap.activeFile) {
        const roomTag = snap.activeRoom === 'slideshow1' ? 'R1' : 'R2';
        line2 = `Active: ${C.brightCyan}[${roomTag}]${C.reset} ${snap.activeFile} ${C.dim}(${snap.activeModel || ''})${C.reset}`;
    } else if (snap.lastResult) {
        const lr = snap.lastResult;
        const roomTag = lr.roomName === 'slideshow1' ? 'R1' : 'R2';
        line2 =
            `Last:   ${C.cyan}[${roomTag}]${C.reset} ${lr.origWidth}x${lr.origHeight}→${lr.outWidth}x${lr.outHeight} ` +
            `(${(lr.elapsedMs / 1000).toFixed(1)}s, ${formatBytes(lr.sizeBytes)}) ${C.dim}${lr.filename}${C.reset}`;
    } else {
        line2 = `Models: ${C.dim}R1=${r1Model}  |  R2=${r2Model}${C.reset}`;
    }

    return [
        padRow(line1, innerWidth),
        padRow(line2, innerWidth)
    ];
}

function getTagStyle(tag, level) {
    if (level === 'error') return `${C.brightRed}[${tag.padEnd(5)}]${C.reset}`;
    if (level === 'warn') return `${C.brightYellow}[${tag.padEnd(5)}]${C.reset}`;
    if (tag === 'ROOM1') return `${C.brightMagenta}[${tag.padEnd(5)}]${C.reset}`;
    if (tag === 'ROOM2') return `${C.brightRed}[${tag.padEnd(5)}]${C.reset}`;
    if (tag === 'LOGIN') return `${C.cyan}[${tag.padEnd(5)}]${C.reset}`;
    if (tag === '4K') return `${C.brightCyan}[${tag.padEnd(5)}]${C.reset}`;
    if (tag === 'DEL') return `${C.yellow}[${tag.padEnd(5)}]${C.reset}`;
    return `${C.green}[${tag.padEnd(5)}]${C.reset}`;
}

function buildFrame(cols = process.stdout.columns || 96, rows = process.stdout.rows || 30) {
    const boxWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, cols - 1));
    const innerWidth = boxWidth - 2;
    const lines = [];

    // Header
    lines.push(sectionBorder('╔', '═', '╗', innerWidth));
    const statusText = state.serverStatus === 'ONLINE'
        ? `${C.brightGreen}● ONLINE${C.reset}`
        : `${C.brightYellow}◌ STARTING${C.reset}`;
    const dirsText = state.dirsTotal > 0
        ? (state.dirsOk === state.dirsTotal
            ? `${C.brightGreen}Dirs: ${state.dirsOk}/${state.dirsTotal} OK${C.reset}`
            : `${C.brightYellow}Dirs: ${state.dirsOk}/${state.dirsTotal} OK${C.reset}`)
        : `${C.dim}Dirs: ...${C.reset}`;
    const uptimeText = `Uptime ${formatClock(Date.now() - state.startedAt)}`;
    const headerContent =
        `${C.bold}${C.white}MEDIA SLIDESHOW SERVER${C.reset}   ` +
        `${statusText}   ` +
        `${C.cyan}http://localhost:${state.port}${C.reset}   ` +
        `${dirsText}   ` +
        `${C.dim}${uptimeText}${C.reset}`;
    lines.push(padRow(headerContent, innerWidth));

    // Rooms
    const rooms = state.getRoomsSnapshot ? state.getRoomsSnapshot() : [];
    for (const room of rooms) {
        const accent = getRoomAccent(room);
        lines.push(sectionBorder('╠', '═', '╣', innerWidth, `${room.label} (${room.roomName})`, C.gray, accent));
        lines.push(...renderRoomRows(room, innerWidth));
    }

    // Blurred Room 1 Login Backdrop
    const loginSnap = typeof state.getLoginBgSnapshot === 'function' ? state.getLoginBgSnapshot() : null;
    lines.push(sectionBorder('╠', '═', '╣', innerWidth, 'LOGIN BACKGROUND (Room 1 Blurred)', C.gray, C.cyan));
    lines.push(...renderLoginBgRows(loginSnap, innerWidth));

    // ComfyUI 4K Upscaler
    if (typeof state.getUpscalerSnapshot === 'function') {
        const upSnap = state.getUpscalerSnapshot();
        lines.push(sectionBorder('╠', '═', '╣', innerWidth, '4K UPSCALER (ComfyUI RAM Cache)', C.gray, C.brightCyan));
        lines.push(...renderUpscalerRows(upSnap, innerWidth));
    }

    // Recent Events
    lines.push(sectionBorder('╠', '═', '╣', innerWidth, 'RECENT EVENTS', C.gray, C.white));
    const reservedRows = lines.length + 1; // +1 for bottom border
    const availableLogRows = Math.max(4, Math.min(12, rows - reservedRows - 1));
    const visibleLogs = state.logs.slice(-availableLogRows);

    if (visibleLogs.length === 0) {
        lines.push(padRow(`${C.dim}No events yet.${C.reset}`, innerWidth));
    } else {
        for (const entry of visibleLogs) {
            const msgColor = entry.level === 'error'
                ? C.red
                : (entry.level === 'warn' ? C.yellow : C.white);
            const rowText = `${C.dim}${entry.time}${C.reset} ${getTagStyle(entry.tag, entry.level)} ${msgColor}${entry.message}${C.reset}`;
            lines.push(padRow(rowText, innerWidth));
        }
    }

    for (let i = Math.max(1, visibleLogs.length); i < availableLogRows; i++) {
        lines.push(padRow('', innerWidth));
    }

    lines.push(sectionBorder('╚', '═', '╝', innerWidth));
    return lines;
}

function render() {
    if (!state.started || !state.isTty) return;
    const frame = buildFrame(process.stdout.columns || 96, process.stdout.rows || 30);
    const output = '\x1b[H' + frame.map(line => `${line}\x1b[K`).join('\n') + '\x1b[J';
    process.stdout.write(output);
}

function scheduleRender() {
    if (!state.started || !state.isTty) return;
    if (state.renderThrottleTimer) return;
    state.renderThrottleTimer = setTimeout(() => {
        state.renderThrottleTimer = null;
        render();
    }, 50);
    if (typeof state.renderThrottleTimer.unref === 'function') {
        state.renderThrottleTimer.unref();
    }
}

function log(tag, message, level = 'info') {
    const cleanTag = String(tag || 'INFO').toUpperCase().slice(0, 5);
    const entry = {
        time: formatTimestamp(),
        tag: cleanTag,
        message: String(message || ''),
        level
    };

    state.logs.push(entry);
    if (state.logs.length > MAX_LOG_ENTRIES) {
        state.logs.shift();
    }

    if (state.started && state.isTty) {
        scheduleRender();
    } else {
        const line = `[${entry.time}] [${cleanTag}] ${entry.message}`;
        if (level === 'error') {
            console.error(line);
        } else if (level === 'warn') {
            console.warn(line);
        } else {
            console.log(line);
        }
    }
}

function start({ port, getRoomsSnapshot, getLoginBgSnapshot, getUpscalerSnapshot } = {}) {
    if (port) state.port = port;
    if (typeof getRoomsSnapshot === 'function') state.getRoomsSnapshot = getRoomsSnapshot;
    state.getLoginBgSnapshot = typeof getLoginBgSnapshot === 'function' ? getLoginBgSnapshot : null;
    state.getUpscalerSnapshot = typeof getUpscalerSnapshot === 'function' ? getUpscalerSnapshot : null;

    state.startedAt = Date.now();
    state.started = true;
    state.isTty = Boolean(process.stdout.isTTY) && process.env.NO_TUI !== '1';

    if (state.isTty) {
        process.stdout.write('\x1b[?25l\x1b[2J\x1b[H');
        if (!state.cleanupBound) {
            state.cleanupBound = true;
            process.stdout.on('resize', render);
            process.on('exit', stop);
        }
        if (!state.refreshTimer) {
            state.refreshTimer = setInterval(render, 500);
            if (typeof state.refreshTimer.unref === 'function') {
                state.refreshTimer.unref();
            }
        }
        render();
    }
}

function stop() {
    if (state.refreshTimer) {
        clearInterval(state.refreshTimer);
        state.refreshTimer = null;
    }
    if (state.renderThrottleTimer) {
        clearTimeout(state.renderThrottleTimer);
        state.renderThrottleTimer = null;
    }
    if (state.isTty) {
        process.stdout.removeListener('resize', render);
        process.stdout.write('\x1b[?25h\n');
    }
    state.started = false;
}

function setServerStatus(status) {
    state.serverStatus = status;
    scheduleRender();
}

function setDirsStatus(okCount, totalCount) {
    state.dirsOk = okCount;
    state.dirsTotal = totalCount;
    scheduleRender();
}

module.exports = {
    start,
    stop,
    render,
    scheduleRender,
    log,
    setServerStatus,
    setDirsStatus,
    buildFrame,
    stripAnsi,
    visibleLen,
    formatClock,
    formatBytes
};
