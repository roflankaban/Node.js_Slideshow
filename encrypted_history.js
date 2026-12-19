const crypto = require('crypto');
const fs = require('fs');
const { promisify } = require('util');

const scryptAsync = promisify(crypto.scrypt);

const MAGIC = Buffer.from('SH2E', 'ascii'); // 4 bytes
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HASH_LEN = 32;
const HEADER_LEN = MAGIC.length + SALT_LEN + IV_LEN;
const MIN_FILE_LEN = HEADER_LEN + TAG_LEN;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const HMAC_SALT = 'slideshow2-hmac-key-v1';
const HEX_DIGEST_RE = /^[a-f0-9]{64}$/;

function createEncryptedHistory(secret) {
    if (typeof secret !== 'string' || secret.length === 0) {
        throw new Error('Encrypted history requires a non-empty secret string.');
    }

    // Deterministic keyed HMAC key derived once from secret so file-path lookups are O(1)
    const hmacKey = crypto.scryptSync(secret, HMAC_SALT, HASH_LEN, SCRYPT_PARAMS);

    function hashPath(fullPath) {
        return crypto
            .createHmac('sha256', hmacKey)
            .update(String(fullPath), 'utf8')
            .digest('hex');
    }

    function packHashes(hashSet) {
        const valid = [];
        for (const h of hashSet) {
            if (typeof h === 'string' && HEX_DIGEST_RE.test(h)) {
                valid.push(h);
            }
        }
        const buf = Buffer.allocUnsafe(valid.length * HASH_LEN);
        for (let i = 0; i < valid.length; i++) {
            buf.write(valid[i], i * HASH_LEN, HASH_LEN, 'hex');
        }
        return buf;
    }

    function unpackHashes(buf) {
        if (!Buffer.isBuffer(buf) || buf.length % HASH_LEN !== 0) {
            throw new Error('Corrupt encrypted history payload length.');
        }
        const set = new Set();
        const count = buf.length / HASH_LEN;
        for (let i = 0; i < count; i++) {
            const start = i * HASH_LEN;
            set.add(buf.subarray(start, start + HASH_LEN).toString('hex'));
        }
        return set;
    }

    function finalizeEncryption(key, salt, iv, plainBuf) {
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        const aad = Buffer.concat([MAGIC, salt, iv]);
        cipher.setAAD(aad);
        const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
        const tag = cipher.getAuthTag();
        return Buffer.concat([aad, tag, ciphertext]);
    }

    function encryptBufferSync(plainBuf) {
        const salt = crypto.randomBytes(SALT_LEN);
        const iv = crypto.randomBytes(IV_LEN);
        const key = crypto.scryptSync(secret, salt, HASH_LEN, SCRYPT_PARAMS);
        return finalizeEncryption(key, salt, iv, plainBuf);
    }

    async function encryptBufferAsync(plainBuf) {
        const salt = crypto.randomBytes(SALT_LEN);
        const iv = crypto.randomBytes(IV_LEN);
        const key = await scryptAsync(secret, salt, HASH_LEN, SCRYPT_PARAMS);
        return finalizeEncryption(key, salt, iv, plainBuf);
    }

    function decryptBufferSync(fileBuf) {
        if (!Buffer.isBuffer(fileBuf) || fileBuf.length < MIN_FILE_LEN) {
            throw new Error('Encrypted history file is too short.');
        }
        if (!fileBuf.subarray(0, MAGIC.length).equals(MAGIC)) {
            throw new Error('Invalid encrypted history header.');
        }
        const saltStart = MAGIC.length;
        const ivStart = saltStart + SALT_LEN;
        const tagStart = ivStart + IV_LEN;
        const dataStart = tagStart + TAG_LEN;

        const salt = fileBuf.subarray(saltStart, ivStart);
        const iv = fileBuf.subarray(ivStart, tagStart);
        const tag = fileBuf.subarray(tagStart, dataStart);
        const ciphertext = fileBuf.subarray(dataStart);
        const aad = fileBuf.subarray(0, tagStart);

        const key = crypto.scryptSync(secret, salt, HASH_LEN, SCRYPT_PARAMS);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    }

    function saveSync(encPath, hashSet) {
        const payload = encryptBufferSync(packHashes(hashSet));
        const tmpPath = `${encPath}.tmp`;
        fs.writeFileSync(tmpPath, payload);
        fs.renameSync(tmpPath, encPath);
    }

    async function saveAsync(encPath, hashSet) {
        const payload = await encryptBufferAsync(packHashes(hashSet));
        const tmpPath = `${encPath}.tmp`;
        await fs.promises.writeFile(tmpPath, payload);
        await fs.promises.rename(tmpPath, encPath);
    }

    function secureWipeFileSync(filePath) {
        if (!fs.existsSync(filePath)) return;
        try {
            const stat = fs.statSync(filePath);
            if (stat.size > 0) {
                const fd = fs.openSync(filePath, 'r+');
                try {
                    const chunkSize = 65536;
                    let remaining = stat.size;
                    let offset = 0;
                    while (remaining > 0) {
                        const len = Math.min(chunkSize, remaining);
                        const rnd = crypto.randomBytes(len);
                        fs.writeSync(fd, rnd, 0, len, offset);
                        offset += len;
                        remaining -= len;
                    }
                    fs.fsyncSync(fd);
                } finally {
                    fs.closeSync(fd);
                }
            }
        } finally {
            fs.unlinkSync(filePath);
        }
    }

    function loadAndMigrateSync(encPath, legacyJsonPath) {
        let set = new Set();
        if (encPath && fs.existsSync(encPath)) {
            const fileBuf = fs.readFileSync(encPath);
            if (fileBuf.length > 0) {
                set = unpackHashes(decryptBufferSync(fileBuf));
            }
        }

        let migratedCount = 0;
        if (legacyJsonPath && fs.existsSync(legacyJsonPath)) {
            const raw = fs.readFileSync(legacyJsonPath, 'utf8').trim();
            if (raw.length > 0) {
                const parsed = JSON.parse(raw);
                if (!Array.isArray(parsed)) {
                    throw new Error('Legacy shownFiles JSON must be an array.');
                }
                for (const entry of parsed) {
                    if (typeof entry === 'string' && entry.length > 0) {
                        set.add(HEX_DIGEST_RE.test(entry) ? entry : hashPath(entry));
                        migratedCount++;
                    }
                }
            }
            saveSync(encPath, set);
            secureWipeFileSync(legacyJsonPath);
        }

        return { set, migratedCount };
    }

    return {
        hashPath,
        encryptBufferSync,
        encryptBufferAsync,
        decryptBufferSync,
        saveSync,
        saveAsync,
        secureWipeFileSync,
        loadAndMigrateSync
    };
}

module.exports = {
    createEncryptedHistory,
    MAGIC
};
