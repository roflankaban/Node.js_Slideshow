const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const fs = require('fs');
const session = require('express-session');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ffmpeg = require('fluent-ffmpeg');
const ui = require('./console_ui');
const upscaler = require('./upscaler');
const { createEncryptedHistory } = require('./encrypted_history');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);
const scriptDir = __dirname;


// --- Configuration ---
const sessionMiddleware = session({
    secret: process.env.SESSION_SECRET || 'slideshow_local_session_secret',
    resave: false,
    saveUninitialized: true,
    cookie: { secure: false } // Set to true if using HTTPS
});

app.use(sessionMiddleware);
io.engine.use(sessionMiddleware);

app.use(express.urlencoded({ extended: true }));

const BASE_DRIVE_PATH = 'L:\\';
const BASE_DRIVE_PATH2 = 'F:\\';

const DEFAULT_IMAGE_DURATION_MS = 30000; // 30 seconds for images

// --- Paths ---
const IMAGES_DIR = path.join(BASE_DRIVE_PATH, 'Images');
const GIFS_DIR = path.join(BASE_DRIVE_PATH, 'Gifs');
const VIDEOS_DIR = path.join(BASE_DRIVE_PATH, 'Video');
const REAL_DIR = path.join(BASE_DRIVE_PATH2, 'Real');
const UNPACKED_DIR = path.join(BASE_DRIVE_PATH2, 'sheesh', 'Unpacked', 'photo');
const VIDEOS_DIR_2 = path.join(BASE_DRIVE_PATH2, '300');
const VIDEOS_DIR_3 = path.join(BASE_DRIVE_PATH2, '300G');
const UNPACKED_VIDEOS_DIR = path.join(BASE_DRIVE_PATH2, 'sheesh', 'Unpacked', 'video');


ui.log('BOOT', 'Checking directory paths...');
const directoriesToCheck = {
    "Images": IMAGES_DIR,
    "Gifs": GIFS_DIR,
    "Videos": VIDEOS_DIR,
    "Real": REAL_DIR,
    "Unpacked Photos": UNPACKED_DIR,
    "Videos 300": VIDEOS_DIR_2,
    "Videos 300G": VIDEOS_DIR_3,
    "Unpacked Videos": UNPACKED_VIDEOS_DIR
};

let okDirsCount = 0;
const totalDirsCount = Object.keys(directoriesToCheck).length;
for (const [name, dirPath] of Object.entries(directoriesToCheck)) {
    if (!fs.existsSync(dirPath)) {
        ui.log('BOOT', `Directory "${name}" not found: ${dirPath}`, 'warn');
    } else {
        okDirsCount++;
    }
}
ui.setDirsStatus(okDirsCount, totalDirsCount);
if (okDirsCount === totalDirsCount) {
    ui.log('BOOT', `All ${totalDirsCount} directory paths OK.`);
} else {
    ui.log('BOOT', `Directory check complete (${okDirsCount}/${totalDirsCount} OK).`, 'warn');
}


const { PASSWORD, SECOND_PASSWORD, S2_HISTORY_KEY } = require('./passwords');
const s2HistoryCrypto = createEncryptedHistory(process.env.S2_HISTORY_KEY || S2_HISTORY_KEY || SECOND_PASSWORD);

// --- Stateful Server Logic ---

const imageExtensions = ['.png', '.jpg', '.jpeg']; // Gifs are now separate
const gifExtension = '.gif'; // Gifs are now separate
const videoExtensions = ['.mp4', '.webm', '.ogg']; // Only these are considered playable videos

// --- State object now includes categorized logic ---
const slideshowState = {
    slideshow1: {
        roomName: 'slideshow1',
        label: 'ROOM 1',
        roomTag: 'ROOM1',
        accent: 'magenta',
        imageDuration: DEFAULT_IMAGE_DURATION_MS,
        directories: [
            // type 'photo'
            { path: IMAGES_DIR, urlPrefix: '/images', mediaType: 'photo' },
            // type 'videogif'
            { path: GIFS_DIR, urlPrefix: '/gifs', mediaType: 'videogif' },
            { path: VIDEOS_DIR, urlPrefix: '/videos1', mediaType: 'videogif' }
        ],
        unplayedPhotos: [],
        playedPhotos: [],
        unplayedVideoGifs: [], // Gifs + Videos
        playedVideoGifs: [],
        shownFilePath: path.join(__dirname, 'shownFiles_s1.json'),
        shownFiles: new Set(), // Global cache of fullPaths
        currentMedia: null,
        timer: null,
        totalFiles: 0,
        totalPhotos: 0,
        totalVideoGifs: 0,
        nextCategory: 'photo',
        playToken: 0,
        isAdvancing: false,
        isScanning: false,
        saveChain: Promise.resolve()
    },
    slideshow2: {
        roomName: 'slideshow2',
        label: 'ROOM 2',
        roomTag: 'ROOM2',
        accent: 'red',
        imageDuration: DEFAULT_IMAGE_DURATION_MS,
        directories: [
            // type 'photo'
            { path: REAL_DIR, urlPrefix: '/real', mediaType: 'photo' },
            { path: UNPACKED_DIR, urlPrefix: '/unpacked', mediaType: 'photo' },
            // type 'videogif'
            { path: VIDEOS_DIR_2, urlPrefix: '/videos2', mediaType: 'videogif' },
            { path: VIDEOS_DIR_3, urlPrefix: '/videos3', mediaType: 'videogif' },
            { path: UNPACKED_VIDEOS_DIR, urlPrefix: '/unpacked_videos', mediaType: 'videogif' }
        ],
        unplayedPhotos: [],
        playedPhotos: [],
        unplayedVideoGifs: [],
        playedVideoGifs: [],
        shownFilePath: path.join(__dirname, 'shownFiles_s2.enc'),
        legacyShownFilePath: path.join(__dirname, 'shownFiles_s2.json'),
        historyCrypto: s2HistoryCrypto,
        shownFiles: new Set(),
        currentMedia: null,
        timer: null,
        totalFiles: 0,
        totalPhotos: 0,
        totalVideoGifs: 0,
        nextCategory: 'photo',
        playToken: 0,
        isAdvancing: false,
        isScanning: false,
        saveChain: Promise.resolve()
    }
};

function getRoomsSnapshot() {
    return [slideshowState.slideshow1, slideshowState.slideshow2].map((s) => {
        const room = io.sockets.adapter.rooms.get(s.roomName);
        const viewers = room ? room.size : 0;
        const playedCount = s.playedPhotos.length + s.playedVideoGifs.length;
        const unplayedCount = s.unplayedPhotos.length + s.unplayedVideoGifs.length;
        let status = 'PAUSED';
        if (s.isScanning) status = 'SCANNING';
        else if (s.timer && s.currentMedia) status = 'PLAYING';

        return {
            roomName: s.roomName,
            label: s.label,
            accent: s.accent,
            viewers,
            status,
            imageDuration: s.imageDuration,
            nextCategory: s.nextCategory,
            totalFiles: s.totalFiles,
            totalPhotos: s.totalPhotos,
            totalVideoGifs: s.totalVideoGifs,
            playedCount,
            unplayedCount,
            currentMedia: s.currentMedia
                ? {
                    url: s.currentMedia.url,
                    filename: path.basename(s.currentMedia.fullPath),
                    mediaType: s.currentMedia.mediaType,
                    category: s.currentMedia.category,
                    size: s.currentMedia.size,
                    startTime: s.currentMedia.startTime,
                    effectiveDuration: s.currentMedia.effectiveDuration,
                    isUpscaled: Boolean(s.currentMedia.upscaledUrl)
                }
                : null
        };
    });
}

function getShownKey(state, fullPath) {
    return state.historyCrypto ? state.historyCrypto.hashPath(fullPath) : fullPath;
}

/**
 * Loads the list of already shown files from its JSON or encrypted HMAC store.
 * @param {object} state - The state object for the slideshow.
 */
function loadPlayedFiles(state) {
    try {
        if (state.historyCrypto) {
            const { set, migratedCount } = state.historyCrypto.loadAndMigrateSync(
                state.shownFilePath,
                state.legacyShownFilePath
            );
            state.shownFiles = set;
            if (migratedCount > 0) {
                ui.log(state.roomTag, `Migrated ${migratedCount} entries to encrypted history and wiped plaintext JSON.`);
            }
            return;
        }
        if (fs.existsSync(state.shownFilePath)) {
            const data = fs.readFileSync(state.shownFilePath, 'utf8');
            // Handle potential empty or invalid JSON
            if (data.trim() === '') {
                state.shownFiles = new Set();
                return;
            }
            const shown = JSON.parse(data);
            state.shownFiles = new Set(shown); // Load into Set
        } else {
            state.shownFiles = new Set();
        }
    } catch (err) {
        ui.log(state.roomTag, `Error loading ${path.basename(state.shownFilePath)}: ${err.message}`, 'error');
        ui.log(state.roomTag, 'Resetting shown files list due to error.', 'warn');
        // If file is corrupt, delete it and start fresh
        try {
            if (fs.existsSync(state.shownFilePath)) {
                fs.unlinkSync(state.shownFilePath);
                ui.log(state.roomTag, 'Corrupt cache file deleted.', 'warn');
            }
        } catch (unlinkErr) {
            ui.log(state.roomTag, `Could not delete corrupt cache file: ${unlinkErr.message}`, 'error');
        }
        state.shownFiles = new Set();
    }
}

/**
 * Asynchronously saves the full list of shown files (serialized per room).
 * @param {object} state - The state object.
 */
function savePlayedFiles(state) {
    if (state.historyCrypto) {
        const snapshot = new Set(state.shownFiles);
        state.saveChain = state.saveChain
            .then(() => state.historyCrypto.saveAsync(state.shownFilePath, snapshot))
            .catch((err) => {
                ui.log(state.roomTag, `Error saving ${path.basename(state.shownFilePath)}: ${err.message}`, 'error');
            });
        return;
    }
    const data = JSON.stringify(Array.from(state.shownFiles));
    state.saveChain = state.saveChain
        .then(() => fs.promises.writeFile(state.shownFilePath, data))
        .catch((err) => {
            ui.log(state.roomTag, `Error saving ${path.basename(state.shownFilePath)}: ${err.message}`, 'error');
        });
}

/**
 * Clears the shown file list for a state (serialized per room).
 * @param {object} state - The state object.
 */
function clearPlayedFiles(state) {
    state.shownFiles = new Set();
    if (state.historyCrypto) {
        state.saveChain = state.saveChain
            .then(() => state.historyCrypto.saveAsync(state.shownFilePath, new Set()))
            .then(() => {
                ui.log(state.roomTag, 'Encrypted played file cache cleared.');
            })
            .catch((err) => {
                ui.log(state.roomTag, `Error clearing ${path.basename(state.shownFilePath)}: ${err.message}`, 'error');
            });
        return;
    }
    state.saveChain = state.saveChain
        .then(() => fs.promises.writeFile(state.shownFilePath, '[]'))
        .then(() => {
            ui.log(state.roomTag, 'Played file cache cleared.');
        })
        .catch((err) => {
            ui.log(state.roomTag, `Error clearing ${path.basename(state.shownFilePath)}: ${err.message}`, 'error');
        });
}

/**
 * Helper function to get video duration AND size.
 * @param {string} filePath - Full path to the file
 * @returns {Promise<object>} - { duration: number, size: number }
 */
function getVideoStats(filePath) {
    return new Promise((resolve, reject) => {
        if (!fs.existsSync(filePath)) {
            return reject(new Error(`File not found: ${filePath}`));
        }
        ffmpeg.ffprobe(filePath, (err, metadata) => {
            if (err) {
                // console.error(`Error probing file ${filePath}:`, err.message); // Too noisy
                return reject(err);
            }
            const duration = metadata.format.duration;
            
            const size = metadata.format.size; 
            
            const result = {
                duration: DEFAULT_IMAGE_DURATION_MS, // Default
                size: size ? parseInt(size, 10) : 0 // Default
            };

            if (duration && duration > 0) {
                result.duration = Math.round(duration * 1000); // Convert to ms
            } else {
                // console.warn(`Could not find valid duration for: ${filePath}. Defaulting.`); // Too noisy
            }
            
            resolve(result); // Resolve with object
        });
    });
}

/**
 * Helper function to get image/gif size.
 * @param {string} filePath - Full path to the file
 * @returns {Promise<object>} - { size: number }
 */
function getImageStats(filePath) {
    return new Promise(async (resolve, reject) => {
        if (!fs.existsSync(filePath)) {
            return reject(new Error(`File not found: ${filePath}`));
        }
        try {
            const stats = await fs.promises.stat(filePath);
            resolve({ size: stats.size });
        } catch (statError) {
            // console.error(`Error getting stats for ${filePath}:`, statError.message); // Too noisy
            reject(statError);
        }
    });
}

/**
 * Formats file size in bytes to a readable string (KB, MB, GB).
 * @param {number} bytes - File size in bytes.
 * @returns {string} - Formatted string.
 */
function formatFileSize(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}


/**
 * Scans folders and sorts files into categorized unplayed/played lists.
 * @param {object} state - The state object
 */
async function scanAndBuildQueue(state) {
    state.isScanning = true;
    ui.log(state.roomTag, 'Scanning files (fast scan)...');
    // Clear current in-memory lists
    state.unplayedPhotos = [];
    state.playedPhotos = [];
    state.unplayedVideoGifs = [];
    state.playedVideoGifs = [];

    let totalPhotos = 0;
    let totalVideoGifs = 0;

    for (const dir of state.directories) {
        if (!fs.existsSync(dir.path)) {
            continue;
        }

        try {
            const files = await fs.promises.readdir(dir.path);

            for (const file of files) {
                const fullPath = path.join(dir.path, file);
                const ext = path.extname(file).toLowerCase();
                
                let duration;
                let clientMediaType; // What the client needs to know ('image' or 'video')
                let category; // Balanced queue category ('photo' or 'videogif')
                let size = -1; // -1 means "not checked"

                // Determine file type
                if (imageExtensions.includes(ext)) {
                    clientMediaType = 'image';
                    category = 'photo';
                    duration = DEFAULT_IMAGE_DURATION_MS;
                } else if (gifExtension === ext) {
                    clientMediaType = 'image'; // Gifs are displayed as images
                    category = 'videogif';
                    duration = DEFAULT_IMAGE_DURATION_MS;
                } else if (videoExtensions.includes(ext)) {
                    clientMediaType = 'video';
                    category = 'videogif';
                    duration = -1; // -1 means "needs check"
                } else {
                    continue; // Unsupported file
                }

                const mediaFile = {
                    url: `${dir.urlPrefix}/${encodeURIComponent(file)}`,
                    mediaType: clientMediaType,
                    category: category,
                    duration: duration,
                    size: size,
                    fullPath: fullPath
                };

                // SORTING: Check against the loaded 'shownFiles' set
                const isShown = state.shownFiles.has(getShownKey(state, fullPath));

                // Add to the correct category list strictly by file type
                if (category === 'photo') {
                    if (isShown) state.playedPhotos.push(mediaFile);
                    else state.unplayedPhotos.push(mediaFile);
                    totalPhotos++;
                } else {
                    if (isShown) state.playedVideoGifs.push(mediaFile);
                    else state.unplayedVideoGifs.push(mediaFile);
                    totalVideoGifs++;
                }
            }
        } catch (err) {
            ui.log(state.roomTag, `Error reading directory ${dir.path}: ${err.message}`, 'error');
        }
    }
    
    // Shuffle all lists
    state.unplayedPhotos = shuffleArray(state.unplayedPhotos);
    state.playedPhotos = shuffleArray(state.playedPhotos);
    state.unplayedVideoGifs = shuffleArray(state.unplayedVideoGifs);
    state.playedVideoGifs = shuffleArray(state.playedVideoGifs);
    
    state.totalFiles = totalPhotos + totalVideoGifs;
    state.totalPhotos = totalPhotos;
    state.totalVideoGifs = totalVideoGifs;
    state.isScanning = false;
    
    const unplayed = state.unplayedPhotos.length + state.unplayedVideoGifs.length;
    const played = state.playedPhotos.length + state.playedVideoGifs.length;
    
    ui.log(
        state.roomTag,
        `Scan complete. Total: ${state.totalFiles} ` +
        `(Photos: ${state.totalPhotos}, Videos/GIFs: ${state.totalVideoGifs}) | ` +
        `Unplayed: ${unplayed}, Played: ${played}`
    );
}

/**
 * Gets media stats (duration, size) JIT.
 * @param {object} state - The room state object.
 * @param {object} media - The media file object.
 * @returns {Promise<boolean>} - True on success, false on failure.
 */
async function getMediaStats(state, media) {
    if (media.size !== -1 && media.duration !== -1) {
        return true; // Stats already loaded
    }

    try {
        if (!fs.existsSync(media.fullPath)) {
            ui.log(state.roomTag, `File missing, skipping: ${path.basename(media.fullPath)}`, 'warn');
            return false;
        }

        if (media.mediaType === 'video') {
            const probeData = await getVideoStats(media.fullPath);
            media.duration = probeData.duration;
            media.size = probeData.size;
        } else { // 'image' or 'gif'
            const statData = await getImageStats(media.fullPath);
            media.size = statData.size;
            // duration is already 30000
        }
        return true; // Success
    } catch (err) {
        ui.log(state.roomTag, `Failed to probe ${path.basename(media.fullPath)}: ${err.message}`, 'warn');
        return false; // Stat failed
    }
}

/**
 * Plays the next media file, alternating equally (50/50) between static photos and videos/gifs.
 * @param {object} state - The state object
 */
async function playNextMedia(state) {
    if (state.timer) {
        clearTimeout(state.timer); // Clear previous slide timer
        state.timer = null;
    }

    state.playToken++;
    const myToken = state.playToken;
    state.isAdvancing = true;

    // --- Queue cycle logic (Reset cycle / Rescan) ---
    if (state.unplayedPhotos.length === 0 && state.unplayedVideoGifs.length === 0) {
        if (state.playedPhotos.length > 0 || state.playedVideoGifs.length > 0) {
            ui.log(state.roomTag, 'All files played. Resetting and reshuffling cycle.');
            state.unplayedPhotos = state.playedPhotos;
            state.unplayedVideoGifs = state.playedVideoGifs;
            state.playedPhotos = [];
            state.playedVideoGifs = [];
            clearPlayedFiles(state);
            state.unplayedPhotos = shuffleArray(state.unplayedPhotos);
            state.unplayedVideoGifs = shuffleArray(state.unplayedVideoGifs);
            state.nextCategory = 'photo';
        } else {
            ui.log(state.roomTag, 'Queue empty. Rescanning directories...');
            await scanAndBuildQueue(state);
            if (state.playToken !== myToken) {
                state.isAdvancing = false;
                return;
            }
            const room = io.sockets.adapter.rooms.get(state.roomName);
            if (!room || room.size === 0) {
                state.isAdvancing = false;
                return;
            }
            if (state.unplayedPhotos.length === 0 && state.unplayedVideoGifs.length === 0) {
                state.isAdvancing = false;
                state.timer = setTimeout(() => playNextMedia(state), 60000);
                return;
            }
        }
    }

    // --- Media selection (Strict 50/50 Alternation) ---
    const hasPhotos = state.unplayedPhotos.length > 0;
    const hasVideoGifs = state.unplayedVideoGifs.length > 0;
    let chosenCategory;
    if (hasPhotos && hasVideoGifs) {
        chosenCategory = state.nextCategory;
    } else if (hasPhotos) {
        chosenCategory = 'photo';
    } else {
        chosenCategory = 'videogif';
    }

    const sourceList = chosenCategory === 'photo' ? state.unplayedPhotos : state.unplayedVideoGifs;
    const media = sourceList.pop();
    if (!media) {
        state.isAdvancing = false;
        return;
    }

    const statsOk = await getMediaStats(state, media);
    if (state.playToken !== myToken) {
        sourceList.push(media);
        state.isAdvancing = false;
        return;
    }
    const activeRoom = io.sockets.adapter.rooms.get(state.roomName);
    if (!activeRoom || activeRoom.size === 0) {
        sourceList.push(media);
        state.isAdvancing = false;
        return;
    }
    if (!statsOk) return playNextMedia(state);

    // Flip turn only after a valid media item is selected
    state.nextCategory = chosenCategory === 'photo' ? 'videogif' : 'photo';

    // --- Duration calculation ---
    const effectiveDuration = (media.mediaType === 'image' || media.duration < state.imageDuration)
        ? state.imageDuration
        : media.duration;
    const isShortVideo = media.mediaType === 'video' && media.duration < (effectiveDuration - 100);

    const cachedUpscale = media.category === 'photo' ? upscaler.getCached(media.fullPath) : null;

    state.currentMedia = {
        ...media,
        startTime: Date.now(),
        effectiveDuration: effectiveDuration,
        isShort: isShortVideo,
        upscaledUrl: cachedUpscale ? cachedUpscale.url : null,
        upscaledDims: cachedUpscale ? `${cachedUpscale.outWidth}x${cachedUpscale.outHeight}` : null
    };
    state.isAdvancing = false;

    const wasPlayedList = media.category === 'photo' ? state.playedPhotos : state.playedVideoGifs;
    wasPlayedList.push(media);
    state.shownFiles.add(getShownKey(state, media.fullPath));
    savePlayedFiles(state);

    const dataToSend = {
        url: media.url,
        mediaType: media.mediaType,
        startTime: state.currentMedia.startTime,
        elapsed: 0,
        duration: media.duration,
        effectiveDuration: effectiveDuration,
        isShort: isShortVideo,
        upscaledUrl: cachedUpscale ? cachedUpscale.url : null,
        upscaledDims: cachedUpscale ? `${cachedUpscale.outWidth}x${cachedUpscale.outHeight}` : null
    };

    // Log playback status
    logSlideshowStatus(state, media, effectiveDuration);

    io.to(state.roomName).emit('new_media', dataToSend);

    if (media.category === 'photo' && !cachedUpscale) {
        upscaler.requestUpscale({
            fullPath: media.fullPath,
            roomName: state.roomName,
            priority: 'current',
            shouldKeepRunning: () => Boolean(state.currentMedia && state.currentMedia.fullPath === media.fullPath && state.timer)
        }).then((entry) => {
            if (entry && state.currentMedia && state.currentMedia.fullPath === media.fullPath && state.timer) {
                state.currentMedia.upscaledUrl = entry.url;
                state.currentMedia.upscaledDims = `${entry.outWidth}x${entry.outHeight}`;
                io.to(state.roomName).emit('media_upscaled', {
                    url: media.url,
                    upscaledUrl: entry.url,
                    origWidth: entry.origWidth,
                    origHeight: entry.origHeight,
                    outWidth: entry.outWidth,
                    outHeight: entry.outHeight
                });
                ui.render();
            }
        }).catch(() => {}).finally(() => {
            scheduleNextPhotoPrefetch(state);
        });
    } else {
        scheduleNextPhotoPrefetch(state);
    }

    if (state.roomName === 'slideshow1' && getLoginRoomSize() > 0) {
        if (loginBgState.timer) {
            clearTimeout(loginBgState.timer);
            loginBgState.timer = null;
        }
        setLoginBgFromMedia(media);
    }

    // --- Advance timer ---
    if (media.mediaType === 'image' || isShortVideo) {
        // Use exact effectiveDuration for images and short looped videos
        state.timer = setTimeout(() => playNextMedia(state), effectiveDuration);
    } else {
        // Safety fallback (+5s) for long videos in case clients miss the ended event
        state.timer = setTimeout(() => playNextMedia(state), effectiveDuration + 5000);
    }
}

// Helper to prefetch 4K upscale for the next queued photo in a room
function scheduleNextPhotoPrefetch(state) {
    const room = io.sockets.adapter.rooms.get(state.roomName);
    if (!room || room.size === 0) return;
    const nextPhoto = state.unplayedPhotos.length > 0
        ? state.unplayedPhotos[state.unplayedPhotos.length - 1]
        : null;
    if (!nextPhoto || upscaler.getCached(nextPhoto.fullPath)) return;

    upscaler.requestUpscale({
        fullPath: nextPhoto.fullPath,
        roomName: state.roomName,
        priority: 'prefetch',
        shouldKeepRunning: () => {
            const activeRoom = io.sockets.adapter.rooms.get(state.roomName);
            return Boolean(activeRoom && activeRoom.size > 0);
        }
    }).catch(() => {});
}

// Helper for formatted playback log
function logSlideshowStatus(state, media, effectiveDuration) {
    const totalPlayed = state.playedPhotos.length + state.playedVideoGifs.length;
    const progressPercent = (state.totalFiles > 0 ? (totalPlayed / state.totalFiles) * 100 : 0).toFixed(1);

    ui.log(
        state.roomTag,
        `${progressPercent}% (${totalPlayed}/${state.totalFiles}) ` +
        `${formatFileSize(media.size)} ${(effectiveDuration / 1000).toFixed(0)}s ` +
        `${path.basename(media.fullPath)}`
    );
}

function shuffleArray(array) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

// --- Route Handlers ---
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/socket.io', express.static(path.join(__dirname, 'node_modules', 'socket.io', 'client-dist')));


app.get('/', (req, res) => {
    res.render('login', { error: req.query.error });
});

app.post('/login', (req, res) => {
    const password = req.body.password;
    if (password === PASSWORD) {
        req.session.authenticated = true;
        return req.session.save(() => res.redirect('/slideshow'));
    } else if (password === SECOND_PASSWORD) {
        req.session.authenticated2 = true;
        return req.session.save(() => res.redirect('/slideshow2'));
    } else {
        res.redirect('/?error=Incorrect password, please try again.');
    }
});

// Middleware for checking authentication
function isAuthenticated(req, res, next) {
    if (req.query.pwd === PASSWORD) {
        req.session.authenticated = true;
        return req.session.save(() => next()); // Persist session before rendering
    }
    if (req.session.authenticated) return next();
    res.redirect('/');
}

function isAuthenticated2(req, res, next) {
   if (req.query.pwd === SECOND_PASSWORD) {
        req.session.authenticated2 = true;
        return req.session.save(() => next()); // Persist session before rendering
    }
    if (req.session.authenticated2) return next();
    res.redirect('/');
}


app.get('/slideshow', isAuthenticated, (req, res) => {
    res.render('slideshow'); // Uses views/slideshow.ejs
});

app.get('/slideshow2', isAuthenticated2, (req, res) => {
    res.render('slideshow2'); // Uses views/slideshow2.ejs
});


// --- Media serving routes --- 
// Protect media endpoints strictly per room.
function mediaAuth1(req, res, next) {
    if (req.session && req.session.authenticated) {
        return next();
    }
    res.status(403).send('Forbidden');
}

function mediaAuth2(req, res, next) {
    if (req.session && req.session.authenticated2) {
        return next();
    }
    res.status(403).send('Forbidden');
}

function registerMediaRoutes(app) {
    app.use('/images', mediaAuth1, express.static(IMAGES_DIR));
    app.use('/gifs', mediaAuth1, express.static(GIFS_DIR));
    app.use('/videos1', mediaAuth1, express.static(VIDEOS_DIR));
    app.use('/real', mediaAuth2, express.static(REAL_DIR));
    app.use('/unpacked', mediaAuth2, express.static(path.join(BASE_DRIVE_PATH2, 'sheesh', 'Unpacked', 'photo')));
    app.use('/videos2', mediaAuth2, express.static(VIDEOS_DIR_2));
    app.use('/videos3', mediaAuth2, express.static(VIDEOS_DIR_3));
    app.use('/unpacked_videos', mediaAuth2, express.static(path.join(BASE_DRIVE_PATH2, 'sheesh', 'Unpacked', 'video')));
}

// Register media routes now
registerMediaRoutes(app);

app.get('/upscaled/:token', (req, res) => {
    const entry = upscaler.getByToken(req.params.token);
    if (!entry) {
        return res.status(404).send('Not Found');
    }
    if (entry.roomName === 'slideshow1' && !(req.session && req.session.authenticated)) {
        return res.status(403).send('Forbidden');
    }
    if (entry.roomName === 'slideshow2' && !(req.session && req.session.authenticated2)) {
        return res.status(403).send('Forbidden');
    }
    res.set('Content-Type', entry.contentType);
    res.set('Cache-Control', 'private, max-age=300');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(entry.buffer);
});

// --- Blurred Room 1 backdrop for Login page (server-baked FFmpeg blur) ---
const LOGIN_BG_INTERVAL_MS = 15000;
const LOGIN_BG_VF = 'scale=960:960:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p,gblur=sigma=10,format=yuvj420p';
const MAX_RECENT_LOGIN_BUFFERS = 3;
const loginBgState = {
    currentMedia: null, // { buffer, sourcePath, filename, token, url }
    recentBuffers: new Map(), // Sliding window so slower mobile devices don't get 403 mid-transition
    timer: null,
    activeProcess: null,
    renderToken: 0
};

function getLoginRoomSize() {
    const room = io.sockets.adapter.rooms.get('login');
    return room ? room.size : 0;
}

function killActiveLoginBgProcess() {
    if (loginBgState.activeProcess) {
        try {
            loginBgState.activeProcess.kill('SIGKILL');
        } catch (e) {}
        loginBgState.activeProcess = null;
    }
}

function runFfmpegBlurPass(filePath, seekSeconds, onSpawn) {
    return new Promise((resolve, reject) => {
        const args = ['-hide_banner', '-loglevel', 'error'];
        if (seekSeconds > 0) {
            args.push('-ss', String(seekSeconds));
        }
        args.push(
            '-i', filePath,
            '-frames:v', '1',
            '-vf', LOGIN_BG_VF,
            '-strict', '-1',
            '-f', 'image2pipe',
            '-vcodec', 'mjpeg',
            '-q:v', '5',
            'pipe:1'
        );

        const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        if (typeof onSpawn === 'function') onSpawn(proc);

        const chunks = [];
        let stderr = '';
        let timedOut = false;

        const killTimer = setTimeout(() => {
            timedOut = true;
            try { proc.kill('SIGKILL'); } catch (e) {}
        }, 10000);
        if (typeof killTimer.unref === 'function') killTimer.unref();

        proc.stdout.on('data', (chunk) => chunks.push(chunk));
        proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

        proc.on('error', (err) => {
            clearTimeout(killTimer);
            reject(err);
        });

        proc.on('close', (code) => {
            clearTimeout(killTimer);
            if (timedOut) {
                return reject(new Error('FFmpeg blur timed out'));
            }
            const buf = Buffer.concat(chunks);
            const isValidJpeg = buf.length > 4 && buf[0] === 0xFF && buf[1] === 0xD8;
            if (code !== 0 || !isValidJpeg) {
                return reject(new Error(stderr.trim() || `FFmpeg exited with code ${code}`));
            }
            resolve(buf);
        });
    });
}

async function renderBlurredLoginBuffer(filePath, mediaType, durationMs, onSpawn) {
    const trySeek = mediaType === 'video' && (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 1500);
    if (trySeek) {
        try {
            return await runFfmpegBlurPass(filePath, 0.5, onSpawn);
        } catch (err) {
            return await runFfmpegBlurPass(filePath, 0, onSpawn);
        }
    }
    return await runFfmpegBlurPass(filePath, 0, onSpawn);
}

async function setLoginBgFromMedia(mediaObj) {
    if (!mediaObj || !mediaObj.fullPath) return false;
    try {
        if (!fs.existsSync(mediaObj.fullPath)) return false;
    } catch (e) {
        return false;
    }

    const myToken = ++loginBgState.renderToken;
    killActiveLoginBgProcess();

    try {
        const buffer = await renderBlurredLoginBuffer(
            mediaObj.fullPath,
            mediaObj.mediaType,
            mediaObj.duration,
            (proc) => { loginBgState.activeProcess = proc; }
        );
        loginBgState.activeProcess = null;

        if (myToken !== loginBgState.renderToken || getLoginRoomSize() === 0) {
            return false;
        }

        const token = crypto.randomBytes(8).toString('hex');
        const url = `/login-bg/${token}`;
        loginBgState.recentBuffers.set(token, buffer);
        while (loginBgState.recentBuffers.size > MAX_RECENT_LOGIN_BUFFERS) {
            const oldestToken = loginBgState.recentBuffers.keys().next().value;
            loginBgState.recentBuffers.delete(oldestToken);
        }
        loginBgState.currentMedia = {
            buffer,
            sourcePath: mediaObj.fullPath,
            filename: path.basename(mediaObj.fullPath),
            token,
            url
        };
        io.to('login').emit('login_bg_media', {
            url,
            mediaType: 'image'
        });
        ui.render();
        return true;
    } catch (err) {
        loginBgState.activeProcess = null;
        if (myToken === loginBgState.renderToken && getLoginRoomSize() > 0) {
            ui.log('LOGIN', `Blur render skipped (${path.basename(mediaObj.fullPath)}): ${err.message}`, 'warn');
        }
        return false;
    }
}

function pickRandomRoom1Media() {
    const s1 = slideshowState.slideshow1;
    const pools = [
        s1.unplayedPhotos,
        s1.playedPhotos,
        s1.unplayedVideoGifs,
        s1.playedVideoGifs
    ].filter(pool => pool.length > 0);
    if (pools.length === 0) return null;

    for (let attempt = 0; attempt < 8; attempt++) {
        const pool = pools[Math.floor(Math.random() * pools.length)];
        const candidate = pool[Math.floor(Math.random() * pool.length)];
        if (candidate && candidate.fullPath && fs.existsSync(candidate.fullPath)) {
            return candidate;
        }
    }
    return null;
}

async function refreshLoginBg() {
    if (loginBgState.timer) {
        clearTimeout(loginBgState.timer);
        loginBgState.timer = null;
    }

    if (getLoginRoomSize() === 0) {
        loginBgState.renderToken++;
        killActiveLoginBgProcess();
        loginBgState.currentMedia = null;
        loginBgState.recentBuffers.clear();
        return;
    }

    const s1 = slideshowState.slideshow1;
    if (s1.currentMedia && s1.timer) {
        const ok = await setLoginBgFromMedia(s1.currentMedia);
        if (ok) return;
    }

    for (let attempt = 0; attempt < 5; attempt++) {
        if (getLoginRoomSize() === 0) break;
        const chosen = pickRandomRoom1Media();
        if (!chosen) break;
        const ok = await setLoginBgFromMedia(chosen);
        if (ok) break;
    }

    if (getLoginRoomSize() > 0 && !(s1.currentMedia && s1.timer)) {
        loginBgState.timer = setTimeout(() => {
            refreshLoginBg();
        }, LOGIN_BG_INTERVAL_MS);
        if (typeof loginBgState.timer.unref === 'function') {
            loginBgState.timer.unref();
        }
    }
}

function getLoginBgSnapshot() {
    const s1 = slideshowState.slideshow1;
    return {
        loginViewers: getLoginRoomSize(),
        activeFilename: loginBgState.currentMedia ? loginBgState.currentMedia.filename : null,
        syncingWithRoom1: Boolean(s1.currentMedia && s1.timer)
    };
}

app.get('/login-bg/:token', (req, res) => {
    const buf = loginBgState.recentBuffers.get(req.params.token);
    if (!Buffer.isBuffer(buf)) {
        return res.status(403).send('Forbidden');
    }
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(buf);
});

// --- Route for site favicon (static stealth triptych fallback) ---
app.get('/favicon.ico', (req, res) => {
    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'public, max-age=86400');
    res.sendFile(path.join(__dirname, 'public', 'favicon.svg'));
});

// --- Server Startup ---
const PORT = process.env.PORT || 5000;
server.listen(PORT, async () => {
    ui.start({
        port: PORT,
        getRoomsSnapshot,
        getLoginBgSnapshot,
        getUpscalerSnapshot: upscaler.getUpscalerSnapshot
    });
    ui.log('BOOT', `Server listening on http://localhost:${PORT}`);
    
    try {
        // Load shown files *before* scanning
        loadPlayedFiles(slideshowState.slideshow1);
        await scanAndBuildQueue(slideshowState.slideshow1);
        
        loadPlayedFiles(slideshowState.slideshow2);
        await scanAndBuildQueue(slideshowState.slideshow2);
        
        ui.setServerStatus('ONLINE');
        ui.log('BOOT', 'Startup scan complete. Waiting for viewers...');
        ui.log('LOGIN', 'Login backdrop active: blurred Room 1 slideshow.');

    } catch (err) {
        ui.log('BOOT', `Error during startup scan: ${err.message}`, 'error');
    }
});

function handleShutdown() {
    loginBgState.renderToken++;
    killActiveLoginBgProcess();
    loginBgState.recentBuffers.clear();
    if (loginBgState.timer) {
        clearTimeout(loginBgState.timer);
        loginBgState.timer = null;
    }
    ui.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);

// --- Socket.IO Logic ---
function resolveRequestedRoom(socket) {
    const queryRoom = socket.handshake?.query?.room;
    if (queryRoom === 'slideshow1' || queryRoom === 'slideshow2' || queryRoom === 'login') {
        return queryRoom;
    }
    const rawReferrer = socket.handshake?.headers?.referer || "";
    const referrer = rawReferrer.split('?')[0];
    if (referrer.endsWith('/slideshow')) return 'slideshow1';
    if (referrer.endsWith('/slideshow2')) return 'slideshow2';
    if (rawReferrer) {
        try {
            if (new URL(rawReferrer).pathname === '/') return 'login';
        } catch (e) {}
    }
    return '';
}

io.on('connection', async (socket) => {
    const requestedRoom = resolveRequestedRoom(socket);
    const sess = socket.request?.session;
    let joinedRoom = ''; 
    let state = null; // Reference to the state object

    if (requestedRoom === 'login') {
        socket.join('login');
        socket.isLoginRoom = true;
        const count = getLoginRoomSize();
        ui.log('LOGIN', `Login viewer connected (${count} active).`);
        if (loginBgState.currentMedia && Buffer.isBuffer(loginBgState.currentMedia.buffer)) {
            socket.emit('login_bg_media', {
                url: loginBgState.currentMedia.url,
                mediaType: 'image'
            });
        } else {
            refreshLoginBg();
        }

        socket.on('request_login_bg', () => {
            if (loginBgState.currentMedia && Buffer.isBuffer(loginBgState.currentMedia.buffer)) {
                socket.emit('login_bg_media', {
                    url: loginBgState.currentMedia.url,
                    mediaType: 'image'
                });
            } else if (!loginBgState.activeProcess) {
                refreshLoginBg();
            }
        });
    } else if (requestedRoom === 'slideshow1') {
        if (!sess || !sess.authenticated) {
            ui.log('AUTH', `Unauthorized socket ${socket.id} tried to join slideshow1`, 'warn');
        } else {
            joinedRoom = 'slideshow1';
            state = slideshowState.slideshow1;
        }
    } else if (requestedRoom === 'slideshow2') {
        if (!sess || !sess.authenticated2) {
            ui.log('AUTH', `Unauthorized socket ${socket.id} tried to join slideshow2`, 'warn');
        } else {
            joinedRoom = 'slideshow2';
            state = slideshowState.slideshow2;
        }
    }

    if (state) {
        socket.join(joinedRoom);
        socket.joinedRoomName = joinedRoom; // Save for disconnect
        socket.state = state; // Save for disconnect

        // --- Sync client ---
        if (state.currentMedia && state.timer) {
            const elapsed = Math.max(0, Date.now() - state.currentMedia.startTime);
            const dataToSend = {
                url: state.currentMedia.url,
                mediaType: state.currentMedia.mediaType,
                startTime: state.currentMedia.startTime,
                elapsed: elapsed,
                duration: state.currentMedia.duration,
                effectiveDuration: state.currentMedia.effectiveDuration,
                isShort: Boolean(state.currentMedia.isShort),
                upscaledUrl: state.currentMedia.upscaledUrl || null
            };
            socket.emit('new_media', dataToSend);
        }

        // --- Start/Resume slideshow ---
        const room = io.sockets.adapter.rooms.get(joinedRoom);
        const roomSize = room ? room.size : 0;
        ui.log(state.roomTag, `Viewer joined (${roomSize} active).`);
        
        if (roomSize > 0 && !state.timer && !state.isAdvancing) { 
            ui.log(state.roomTag, 'First viewer joined. Starting playback...');
            playNextMedia(state);
        }
    }

    // --- Logic for pausing ---
    socket.on('disconnecting', async () => {
        if (socket.isLoginRoom) {
            const loginSize = getLoginRoomSize();
            if (loginSize <= 1) {
                loginBgState.renderToken++;
                killActiveLoginBgProcess();
                if (loginBgState.timer) {
                    clearTimeout(loginBgState.timer);
                    loginBgState.timer = null;
                }
                loginBgState.currentMedia = null;
                loginBgState.recentBuffers.clear();
                ui.log('LOGIN', 'All login viewers disconnected. Backdrop paused.');
            }
        }
        if (socket.state && socket.joinedRoomName) {
            const state = socket.state;
            const roomName = socket.joinedRoomName;
            
            // We must get the room size *before* the socket disconnects
            const room = io.sockets.adapter.rooms.get(roomName);
            const roomSize = room ? room.size : 0;
            
            // If this socket is the *last* one in the room
            if (roomSize === 1) { 
                ui.log(state.roomTag, 'Last viewer disconnected. Pausing slideshow.');
                state.playToken++;
                if (state.timer) {
                    clearTimeout(state.timer);
                    state.timer = null; // Mark as "paused"
                }
                state.currentMedia = null;
                state.isAdvancing = false;
                upscaler.cancelPendingForRoom(roomName);
            } else if (roomSize > 1) {
                ui.log(state.roomTag, `Viewer disconnected (${roomSize - 1} remaining).`);
            }
        }
    });

    socket.on('disconnect', () => {
        ui.render();
    });
    
    socket.on('seek_media', (data) => {
        const s = socket.state;
        if (!s || !s.currentMedia || !data || typeof data.newTime !== 'number' || !Number.isFinite(data.newTime)) {
            return;
        }
        if (data.url && data.url !== s.currentMedia.url) {
            return;
        }
        const newTime = Math.max(0, Math.min(data.newTime, s.currentMedia.effectiveDuration));
        s.currentMedia.startTime = Date.now() - newTime;
        io.to(s.roomName).emit('sync_time', {
            url: s.currentMedia.url,
            startTime: s.currentMedia.startTime,
            elapsed: newTime
        });

        if (s.timer) clearTimeout(s.timer);

        const isShort = Boolean(s.currentMedia.isShort);
        
        if (s.currentMedia.mediaType === 'image' || isShort) {
            // For images and short looped videos, timer matches remaining effectiveDuration
            const remaining = s.currentMedia.effectiveDuration - newTime;
            s.timer = setTimeout(() => playNextMedia(s), Math.max(remaining, 0));
        } else {
            // For long videos, safety timer is remaining file duration + 5s
            const remainingFile = s.currentMedia.duration - newTime;
            s.timer = setTimeout(() => playNextMedia(s), Math.max(remainingFile, 0) + 5000);
        }
        ui.render();
    });

    socket.on('media_finished', (data) => {
        const s = socket.state;
        if (!s || !s.currentMedia) return;
        if (data && data.url && data.url !== s.currentMedia.url) return;

        const isShort = Boolean(s.currentMedia.isShort);
        if (!data?.isError && isShort) return;

        if (s.currentMedia.mediaType === 'video' || data?.isError) {
            ui.log(s.roomTag, 'Video finished signal received. Advancing.');
            playNextMedia(s);
        }
    });

    // --- Delete Logic (scoped strictly to current authenticated room with explicit confirmation) ---
    function handleDeleteMedia(socket, data) {
        const state = socket.state;
        if (!state || !data || typeof data.imageUrl !== 'string' || data.confirmed !== true) return;

        const { imageUrl } = data;
        ui.log('DEL', `[${state.roomName}] Delete confirmed for ${path.basename(imageUrl)}`);

        let fullPath = null;
        let wasCurrent = false;
        let mediaObject = null;

        // Find the file in the room's state
        const findFile = (url) => {
            const lists = [
                state.unplayedPhotos,
                state.playedPhotos,
                state.unplayedVideoGifs,
                state.playedVideoGifs
            ];
            for (const list of lists) {
                const found = list.find(f => f.url === url);
                if (found) return found;
            }
            return null;
        };

        if (state.currentMedia && state.currentMedia.url === imageUrl) {
            mediaObject = state.currentMedia;
            wasCurrent = true;
        } else {
            mediaObject = findFile(imageUrl);
        }

        if (mediaObject) {
            fullPath = mediaObject.fullPath;
        } else {
            // Fallback strictly scoped to this room's directories and protected against path traversal
            const dir = state.directories.find(d => imageUrl.startsWith(d.urlPrefix + '/'));
            if (!dir) {
                ui.log('DEL', `[${state.roomName}] Invalid or cross-room URL: ${imageUrl}`, 'error');
                return;
            }
            let decodedName;
            try {
                decodedName = decodeURIComponent(path.basename(imageUrl));
            } catch (e) {
                ui.log('DEL', `[${state.roomName}] Malformed URL: ${imageUrl}`, 'error');
                return;
            }
            const resolvedDir = path.resolve(dir.path);
            const candidatePath = path.resolve(resolvedDir, decodedName);
            if (!candidatePath.startsWith(resolvedDir + path.sep)) {
                ui.log('DEL', `[${state.roomName}] Path traversal blocked: ${imageUrl}`, 'error');
                return;
            }
            fullPath = candidatePath;
        }

        fs.unlink(fullPath, (err) => {
            if (err) {
                ui.log('DEL', `Error deleting file: ${err.message}`, 'error');
                return;
            }
            ui.log('DEL', `Deleted permanently: ${path.basename(fullPath)}`, 'warn');

            // Remove from all lists
            state.unplayedPhotos = state.unplayedPhotos.filter(f => f.fullPath !== fullPath);
            state.playedPhotos = state.playedPhotos.filter(f => f.fullPath !== fullPath);
            state.unplayedVideoGifs = state.unplayedVideoGifs.filter(f => f.fullPath !== fullPath);
            state.playedVideoGifs = state.playedVideoGifs.filter(f => f.fullPath !== fullPath);

            // Remove from shown files cache
            const shownKey = getShownKey(state, fullPath);
            if (state.shownFiles.has(shownKey)) {
                state.shownFiles.delete(shownKey);
                savePlayedFiles(state); // Save the removal
            }

            // Update total count
            state.totalFiles = state.unplayedPhotos.length + state.playedPhotos.length + state.unplayedVideoGifs.length + state.playedVideoGifs.length;
            state.totalPhotos = state.unplayedPhotos.length + state.playedPhotos.length;
            state.totalVideoGifs = state.unplayedVideoGifs.length + state.playedVideoGifs.length;

            if (loginBgState.currentMedia && loginBgState.currentMedia.sourcePath === fullPath) {
                refreshLoginBg();
            }

            upscaler.evictByPath(fullPath);

            if (wasCurrent) {
                ui.log(state.roomTag, 'Current media deleted. Advancing to next.');
                playNextMedia(state);
            } else {
                ui.render();
            }
        });
    }

    socket.on('delete_media', (data) => handleDeleteMedia(socket, data));

    socket.on('set_duration', (newMs) => {
        if (!socket.state) return;
        const parsed = parseInt(newMs, 10);
        if (!Number.isFinite(parsed) || parsed < 1000) return;
        socket.state.imageDuration = parsed;
        ui.log(socket.state.roomTag, `Slide duration updated to ${socket.state.imageDuration / 1000}s`);
    });
});
