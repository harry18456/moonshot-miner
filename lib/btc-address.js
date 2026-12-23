// Bitcoin mainnet address -> scriptPubKey, with full checksum verification.
//
// The wallet address is the one value that decides who is paid if a block is
// ever found, so "looks plausible" is not enough: a typo has to be caught
// locally, and the worker needs the exact scriptPubKey to check that the
// pool's coinbase really pays this address. Covers Base58Check (P2PKH, P2SH),
// Bech32 (BIP173, witness v0) and Bech32m (BIP350, witness v1..16).
//
// Pure: strings in, plain objects / Buffers out. Nothing in this file throws,
// whatever it is given.

const { sha256d } = require('./hash-utils');

// BIP173 caps a Bech32 string at 90 characters and no Base58Check address
// comes close, so longer input is refused before any decoding work is done.
const MAX_ADDRESS_LENGTH = 90;

// Up to this length the head and tail kept by maskAddress() would show nearly
// the whole value, so nothing of it is shown at all.
const MASK_ALL_UP_TO_LENGTH = 12;
// The characters maskAddress() keeps from the start of an address.
const MASK_HEAD_LENGTH = 6;

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_VALUES = new Map(Array.from(BASE58_ALPHABET, (ch, value) => [ch, BigInt(value)]));
// 1 version byte + 20-byte hash + 4 checksum bytes.
const BASE58_PAYLOAD_BYTES = 25;
const BASE58_CHECKSUM_BYTES = 4;
const VERSION_P2PKH = 0x00;
const VERSION_P2SH = 0x05;

const MAINNET_HRP = 'bc';
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_VALUES = new Map(Array.from(BECH32_CHARSET, (ch, value) => [ch, value]));
const BECH32_GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32_CHECKSUM_SYMBOLS = 6;
// What the checksum polynomial must come to: BIP173 for witness v0, BIP350
// (Bech32m) for witness v1..16.
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;
const MAX_WITNESS_VERSION = 16;
const MIN_WITNESS_PROGRAM_BYTES = 2;
const MAX_WITNESS_PROGRAM_BYTES = 40;

const OP_0 = 0x00;
// OP_1..OP_16 are 0x51..0x60, so witness version n >= 1 is OP_N_BASE + n.
const OP_N_BASE = 0x50;
const OP_DUP = 0x76;
const OP_EQUAL = 0x87;
const OP_EQUALVERIFY = 0x88;
const OP_HASH160 = 0xa9;
const OP_CHECKSIG = 0xac;

// Shared precondition of the decoders below.
function isCandidate(address) {
    return typeof address === 'string' && address.length > 0 && address.length <= MAX_ADDRESS_LENGTH;
}

// Exact-size Buffer that owns its memory. Small Buffers normally come out of
// Node's shared 8 kB pool, and a structured clone of such a Buffer (which is
// what postMessage to a worker makes) copies the whole pool, unrelated bytes
// included.
function ownedBuffer(bytes) {
    const buffer = Buffer.alloc(bytes.length);
    buffer.set(bytes);
    return buffer;
}

// Split Bech32/Bech32m text into its human-readable part and 5-bit symbols.
// Returns null when the text is not shaped like Bech32 at all.
function parseBech32(address) {
    // ASCII is checked BEFORE folding case: toLowerCase() turns some non-ASCII
    // look-alikes into ASCII letters (U+212A, the Kelvin sign, becomes 'k').
    if (!/^[\x21-\x7e]+$/.test(address)) return null;
    const lower = address.toLowerCase();
    // BIP173: all lowercase or all uppercase, never a mix.
    if (address !== lower && address !== address.toUpperCase()) return null;
    // '1' may also occur inside the human-readable part: the last one separates.
    const separator = lower.lastIndexOf('1');
    if (separator < 1) return null;
    const symbols = Array.from(lower.slice(separator + 1), (ch) => BECH32_VALUES.get(ch));
    if (symbols.length < BECH32_CHECKSUM_SYMBOLS || symbols.includes(undefined)) return null;
    return { hrp: lower.slice(0, separator), symbols };
}

// BIP173 checksum polynomial over the expanded human-readable part followed by
// every data symbol (checksum included). Yields 1 for valid Bech32 and
// 0x2bc830a3 for valid Bech32m.
function bech32Polymod(hrp, symbols) {
    const codes = Array.from(hrp, (ch) => ch.charCodeAt(0));
    const values = [...codes.map((code) => code >> 5), 0, ...codes.map((code) => code & 31), ...symbols];
    let chk = 1;
    for (const value of values) {
        const top = chk >>> 25;
        chk = ((chk & 0x1ffffff) << 5) ^ value;
        for (let i = 0; i < BECH32_GENERATOR.length; i++) {
            if ((top >>> i) & 1) chk ^= BECH32_GENERATOR[i];
        }
    }
    return chk;
}

// Regroup 5-bit symbols into bytes. Returns null when the leftover bits are
// not valid encoder padding: a whole unused symbol, or any bit that is set.
// Both would let several different strings name the same script.
function symbolsToBytes(symbols) {
    const bytes = [];
    let acc = 0;
    let bits = 0;
    for (const symbol of symbols) {
        acc = ((acc << 5) | symbol) & 0xfff;
        bits += 5;
        if (bits >= 8) {
            bits -= 8;
            bytes.push((acc >> bits) & 0xff);
        }
    }
    if (bits >= 5 || (acc & ((1 << bits) - 1)) !== 0) return null;
    return bytes;
}

function witnessType(version, programLength) {
    if (version === 0) return programLength === 20 ? 'p2wpkh' : 'p2wsh';
    return version === 1 && programLength === 32 ? 'p2tr' : 'witness_unknown';
}

// Decode a native segwit address (BIP173 + BIP350) for mainnet, or null.
function decodeSegwitAddress(address) {
    const parsed = parseBech32(address);
    if (parsed === null || parsed.hrp !== MAINNET_HRP) return null;
    const data = parsed.symbols.slice(0, -BECH32_CHECKSUM_SYMBOLS);
    if (data.length === 0 || data[0] > MAX_WITNESS_VERSION) return null;
    const version = data[0];
    // BIP350: v0 keeps the Bech32 constant, v1+ must use the Bech32m one.
    // Accepting either for a version would weaken typo detection and, for
    // v1+, bring back the insertion weakness Bech32m was created to fix.
    const expected = version === 0 ? BECH32_CONST : BECH32M_CONST;
    if (bech32Polymod(parsed.hrp, parsed.symbols) !== expected) return null;
    const program = symbolsToBytes(data.slice(1));
    if (program === null) return null;
    if (program.length < MIN_WITNESS_PROGRAM_BYTES || program.length > MAX_WITNESS_PROGRAM_BYTES) return null;
    // BIP141 defines v0 programs of 20 and 32 bytes only; any other length can
    // never be spent, so paying to it would burn the reward.
    if (version === 0 && program.length !== 20 && program.length !== 32) return null;
    const opcode = version === 0 ? OP_0 : OP_N_BASE + version;
    return {
        type: witnessType(version, program.length),
        script: ownedBuffer([opcode, program.length, ...program]),
    };
}

// Bytes behind Base58 text, or null when a character is outside the alphabet.
function base58Decode(text) {
    let value = 0n;
    for (const ch of text) {
        const digit = BASE58_VALUES.get(ch);
        if (digit === undefined) return null;
        value = value * 58n + digit;
    }
    // A number cannot carry leading zero bytes, so Base58 spells each of them
    // as one leading '1'.
    const leadingZeros = text.length - text.replace(/^1+/, '').length;
    const hex = value === 0n ? '' : value.toString(16);
    const digits = Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, 'hex');
    return Buffer.concat([Buffer.alloc(leadingZeros), digits]);
}

// Decode a Base58Check P2PKH or P2SH address for mainnet, or null.
function decodeBase58Address(address) {
    const payload = base58Decode(address);
    if (payload === null || payload.length !== BASE58_PAYLOAD_BYTES) return null;
    const versionAndHash = payload.subarray(0, BASE58_PAYLOAD_BYTES - BASE58_CHECKSUM_BYTES);
    const checksum = payload.subarray(BASE58_PAYLOAD_BYTES - BASE58_CHECKSUM_BYTES);
    if (!sha256d(versionAndHash).subarray(0, BASE58_CHECKSUM_BYTES).equals(checksum)) return null;
    const version = versionAndHash[0];
    const hash = versionAndHash.subarray(1);
    if (version === VERSION_P2PKH) {
        const script = [OP_DUP, OP_HASH160, hash.length, ...hash, OP_EQUALVERIFY, OP_CHECKSIG];
        return { type: 'p2pkh', script: ownedBuffer(script) };
    }
    if (version === VERSION_P2SH) {
        return { type: 'p2sh', script: ownedBuffer([OP_HASH160, hash.length, ...hash, OP_EQUAL]) };
    }
    // Any other version byte is another network or another kind of data
    // (testnet, an altcoin, a WIF private key): never something to pay to.
    return null;
}

/**
 * Decode a Bitcoin mainnet address into the scriptPubKey it pays to.
 * The input is taken literally: surrounding whitespace is not trimmed (see
 * normalizeAddress).
 * @param {string} address
 * @returns {{ type: 'p2pkh'|'p2sh'|'p2wpkh'|'p2wsh'|'p2tr'|'witness_unknown', script: Buffer } | null}
 *   null when malformed, bad checksum, or not Bitcoin mainnet. Never throws.
 */
function decodeAddress(address) {
    if (!isCandidate(address)) return null;
    // No text is valid in both encodings (mainnet Base58Check addresses start
    // with '1' or '3', segwit ones with 'bc1'), so the order cannot matter.
    return decodeSegwitAddress(address) || decodeBase58Address(address);
}

/**
 * Full validity check of a Bitcoin mainnet address, checksum included.
 * @param {string} address
 * @returns {boolean} true iff decodeAddress() accepts the address
 */
function isValidBtcAddress(address) {
    return decodeAddress(address) !== null;
}

/**
 * Whether an address can safely receive a block reward.
 * Stricter than isValidBtcAddress(): a witness program of a version or length
 * that has no spending rules yet is a well-formed address (BIP350 says wallets
 * must accept it), but anyone could spend coins sent there. A typo cannot
 * produce one, the checksum sees to that; this guards against pasting an
 * address that was never meant to hold money.
 * @param {string} address
 * @returns {boolean}
 */
function isPayoutAddress(address) {
    const decoded = decodeAddress(address);
    return decoded !== null && decoded.type !== 'witness_unknown';
}

/**
 * The scriptPubKey a Bitcoin mainnet address pays to.
 * @param {string} address
 * @returns {Buffer|null} a fresh copy of the scriptPubKey, or null when the
 *   address is not a valid mainnet address
 */
function addressToScript(address) {
    // decodeAddress() builds a new Buffer on every call and keeps no reference
    // to it, so the script it returns already is the caller's private copy.
    const decoded = decodeAddress(address);
    return decoded === null ? null : decoded.script;
}

/**
 * Canonical text form of what the user typed or pasted.
 * @param {string} address
 * @returns {string} the trimmed text, lower-cased when it is a valid
 *   all-uppercase Bech32/Bech32m address; '' for non-strings
 */
function normalizeAddress(address) {
    if (typeof address !== 'string') return '';
    const trimmed = address.trim();
    // Only text that already decodes as a segwit address may be lower-cased
    // (BIP173 allows the all-uppercase form, as used in QR codes). Base58 is
    // case-sensitive: folding it would name a different address, or none.
    const isSegwit = isCandidate(trimmed) && decodeSegwitAddress(trimmed) !== null;
    return isSegwit ? trimmed.toLowerCase() : trimmed;
}

/**
 * Shorten an address for log files: enough to recognise it, too little to
 * copy it or to tie a shared log to a wallet.
 * @param {string} address
 * @returns {string} first 6 + '...' + last 4 characters; '***' when the text
 *   has 12 characters or fewer; '' for non-strings
 */
function maskAddress(address) {
    if (typeof address !== 'string') return '';
    if (address.length <= MASK_ALL_UP_TO_LENGTH) return '***';
    const visible = `${address.slice(0, MASK_HEAD_LENGTH)}...${address.slice(-4)}`;
    // The text may be unvalidated input on its way into a log file: keep it on
    // one line and free of control or non-ASCII characters.
    return visible.replace(/[^\x20-\x7e]/g, '?');
}

// What a pool says is cut to a fixed length (sanitizeText), and the cut can
// fall inside an address. Where the text ends with the start of the address,
// with or without the dots of the cut, no more of it stays than the short form
// shows.
function maskCutOffAddress(text, address) {
    const end = text.endsWith('...') ? text.length - 3 : text.length;
    for (let length = Math.min(address.length - 1, end); length > MASK_HEAD_LENGTH; length--) {
        // Compared piece by piece: small letters can be longer than capitals.
        if (text.slice(end - length, end).toLowerCase() === address.slice(0, length).toLowerCase()) {
            return `${text.slice(0, end - length)}${maskAddress(address).slice(0, MASK_HEAD_LENGTH)}...`;
        }
    }
    return text;
}

/**
 * The same text with every occurrence of `address` shortened the way
 * maskAddress() does it, and with one that is cut off at the end of the text
 * shortened as well. A pool can repeat the address it was given in what it
 * says; this is applied before such text goes into the log. It finds the
 * address as it is written: a pool that sets out to disguise it (it knows the
 * address anyway) is not stopped by this.
 * @param {unknown} text
 * @param {unknown} address a whole address: text of 12 characters or fewer is not looked for
 * @returns {unknown} `text` itself when it is not a string, or when there is no address to look for
 */
function maskAddressIn(text, address) {
    if (typeof text !== 'string' || typeof address !== 'string' || address.length <= MASK_ALL_UP_TO_LENGTH) return text;
    const literal = address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const short = maskAddress(address);
    // In capitals or not: a bech32 address means the same either way.
    return maskCutOffAddress(text.replace(new RegExp(literal, 'gi'), () => short), address);
}

module.exports = {
    decodeAddress,
    isValidBtcAddress,
    isPayoutAddress,
    addressToScript,
    normalizeAddress,
    maskAddress,
    maskAddressIn,
};
