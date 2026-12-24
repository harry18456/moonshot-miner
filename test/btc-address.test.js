const assert = require('assert');
const crypto = require('crypto');
const {
    decodeAddress,
    isValidBtcAddress,
    isPayoutAddress,
    addressToScript,
    normalizeAddress,
    maskAddress,
    maskAddressIn,
} = require('../lib/btc-address');

// ---------------------------------------------------------------------------
// Vectors copied VERBATIM from the BIP texts (github.com/bitcoin/bips, master):
// bip-0350.mediawiki "Test vectors for v0-v16 native segregated witness
// addresses" and bip-0173.mediawiki "Examples" / "Test vectors".
// Only the `type` column is ours; addresses, scripts and reasons are the BIPs'.
// ---------------------------------------------------------------------------

// [address, scriptPubKey hex, type]
const BIP350_VALID_MAINNET = [
    ['BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4',
        '0014751e76e8199196d454941c45d1b3a323f1433bd6', 'p2wpkh'],
    ['bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kt5nd6y',
        '5128751e76e8199196d454941c45d1b3a323f1433bd6751e76e8199196d454941c45d1b3a323f1433bd6', 'witness_unknown'],
    ['BC1SW50QGDZ25J',
        '6002751e', 'witness_unknown'],
    ['bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs',
        '5210751e76e8199196d454941c45d1b3a323', 'witness_unknown'],
    ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0',
        '512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'p2tr'],
];

// Valid in BIP350, but testnet: the wrong network for this app. Their scripts
// are kept so the test-local encoder below is pinned by them as well.
const BIP350_VALID_TESTNET = [
    ['tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7',
        '00201863143c14c5166804bd19203356da136c985678cd4d27a1b8c6329604903262'],
    ['tb1qqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesrxh6hy',
        '0020000000c4a5cad46221b2a187905e5266362b99d5e91c6ce24d165dab93e86433'],
    ['tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c',
        '5120000000c4a5cad46221b2a187905e5266362b99d5e91c6ce24d165dab93e86433'],
];

// [address, reason given by BIP350]
const BIP350_INVALID = [
    ['tc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq5zuyut', 'Invalid human-readable part'],
    ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd', 'Invalid checksum (Bech32 instead of Bech32m)'],
    ['tb1z0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqglt7rf', 'Invalid checksum (Bech32 instead of Bech32m)'],
    ['BC1S0XLXVLHEMJA6C4DQV22UAPCTQUPFHLXM9H8Z3K2E72Q4K9HCZ7VQ54WELL', 'Invalid checksum (Bech32 instead of Bech32m)'],
    ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh', 'Invalid checksum (Bech32m instead of Bech32)'],
    ['tb1q0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq24jc47', 'Invalid checksum (Bech32m instead of Bech32)'],
    ['bc1p38j9r5y49hruaue7wxjce0updqjuyyx0kh56v8s25huc6995vvpql3jow4', 'Invalid character in checksum'],
    ['BC130XLXVLHEMJA6C4DQV22UAPCTQUPFHLXM9H8Z3K2E72Q4K9HCZ7VQ7ZWS8R', 'Invalid witness version'],
    ['bc1pw5dgrnzv', 'Invalid program length (1 byte)'],
    ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7v8n0nx0muaewav253zgeav', 'Invalid program length (41 bytes)'],
    ['BC1QR508D6QEJXTDG4Y5R3ZARVARYV98GJ9P', 'Invalid program length for witness version 0 (per BIP141)'],
    ['tb1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq47Zagq', 'Mixed case'],
    ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7v07qwwzcrf', 'zero padding of more than 4 bits'],
    ['tb1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vpggkg4j', 'Non-zero padding in 8-to-5 conversion'],
    ['bc1gmk9yu', 'Empty data section'],
];

// BIP173 "Examples": one public key; the P2WSH examples wrap `key OP_CHECKSIG`.
const BIP173_PUBKEY = '0279BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798';
const BIP173_MAINNET_P2WPKH = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const BIP173_TESTNET_P2WPKH = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
const BIP173_MAINNET_P2WSH = 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3';
const BIP173_TESTNET_P2WSH = 'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7';

// BIP173 listed these v1+ addresses as VALID. They carry the original Bech32
// checksum, which BIP350 deliberately outlawed for v1+, so they must now fail.
// [address, scriptPubKey hex]
const BIP173_SUPERSEDED = [
    ['bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7k7grplx',
        '5128751e76e8199196d454941c45d1b3a323f1433bd6751e76e8199196d454941c45d1b3a323f1433bd6'],
    ['BC1SW50QA3JX3S',
        '6002751e'],
    ['bc1zw508d6qejxtdg4y5r3zarvaryvg6kdaj',
        '5210751e76e8199196d454941c45d1b3a323'],
];

// [address, reason given by BIP173]
const BIP173_INVALID = [
    ['tc1qw508d6qejxtdg4y5r3zarvary0c5xw7kg3g4ty', 'Invalid human-readable part'],
    ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5', 'Invalid checksum'],
    ['BC13W508D6QEJXTDG4Y5R3ZARVARY0C5XW7KN40WF2', 'Invalid witness version'],
    ['bc1rw5uspcuh', 'Invalid program length'],
    ['bc10w508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kw5rljs90', 'Invalid program length'],
    ['BC1QR508D6QEJXTDG4Y5R3ZARVARYV98GJ9P', 'Invalid program length for witness version 0 (per BIP141)'],
    ['tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sL5k7', 'Mixed case'],
    ['bc1zw508d6qejxtdg4y5r3zarvaryvqyzf3du', 'zero padding of more than 4 bits'],
    ['tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3pjxtptv', 'Non-zero padding in 8-to-5 conversion'],
    ['bc1gmk9yu', 'Empty data section'],
];

// Every generic Bech32 (BIP173) and Bech32m (BIP350) test string, valid and
// invalid alike. None is a mainnet segwit address, so all must be refused
// without throwing (several carry control or non-ASCII characters).
const BIP_GENERIC_STRINGS = [
    'A12UEL5L',
    'a12uel5l',
    'an83characterlonghumanreadablepartthatcontainsthenumber1andtheexcludedcharactersbio1tt5tgs',
    'abcdef1qpzry9x8gf2tvdw0s3jn54khce6mua7lmqqqxw',
    '11qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqc8247j',
    'split1checkupstagehandshakeupstreamerranterredcaperred2y9e3w',
    '?1ezyfcl',
    '\x20' + '1nwldj5',
    '\x7f' + '1axkwrx',
    '\x80' + '1eym55h',
    'an84characterslonghumanreadablepartthatcontainsthenumber1andtheexcludedcharactersbio1569pvx',
    'pzry9x0s0muk',
    '1pzry9x0s0muk',
    'x1b4n0q5v',
    'li1dgmt3',
    'de1lg7wt' + '\xff',
    'A1G7SGD8',
    '10a06t8',
    '1qzzfhee',
    'A1LQFN3A',
    'a1lqfn3a',
    'an83characterlonghumanreadablepartthatcontainsthetheexcludedcharactersbioandnumber11sg7hg6',
    'abcdef1l7aum6echk45nj3s0wdvt2fg8x9yrzpqzd3ryx',
    '11llllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllllludsr8',
    'split1checkupstagehandshakeupstreamerranterredcaperredlc445v',
    '?1v759aa',
    '\x20' + '1xj0phk',
    '\x7f' + '1g6xzxy',
    '\x80' + '1vctc34',
    'an84characterslonghumanreadablepartthatcontainsthetheexcludedcharactersbioandnumber11d6pts4',
    'qyrz8wqd2c9m',
    '1qyrz8wqd2c9m',
    'y1b0jsk6g',
    'lt1igcx5c0',
    'in1muywd',
    'mm1crxm3i',
    'au1s5cgom',
    'M1VUXWEZ',
    '16plkw9',
    '1p2gdwpf',
];

// Base58Check known answers (the genesis block address and a P2SH address).
const KNOWN_P2PKH = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const KNOWN_P2PKH_SCRIPT = '76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac';
const KNOWN_P2SH = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy';
const KNOWN_P2SH_SCRIPT = 'a914b472a266d0bd89c13706a4132ccfb16f7c3b9fcb87';
const TESTNET_P2PKH = 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn';

// ---------------------------------------------------------------------------
// Test-local ENCODERS. The library only decodes, so a round trip through these
// is not circular; they are pinned to the published vectors before being used.
// ---------------------------------------------------------------------------
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;

function sha256(buffer) {
    return crypto.createHash('sha256').update(buffer).digest();
}

function base58CheckEncode(version, hash) {
    const body = Buffer.concat([Buffer.from([version]), hash]);
    const payload = Buffer.concat([body, sha256(sha256(body)).subarray(0, 4)]);
    let rest = BigInt(`0x${payload.toString('hex')}`);
    let text = '';
    while (rest > 0n) {
        text = BASE58_ALPHABET[Number(rest % 58n)] + text;
        rest /= 58n;
    }
    return '1'.repeat(payload.findIndex((byte) => byte !== 0)) + text;
}

function bech32Polymod(values) {
    const generator = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const value of values) {
        const top = chk >>> 25;
        chk = ((chk & 0x1ffffff) << 5) ^ value;
        generator.forEach((g, i) => {
            if ((top >>> i) & 1) chk ^= g;
        });
    }
    return chk;
}

// Checksum and spell out raw 5-bit symbols, whatever they are: this is what
// lets the tests forge well-checksummed but otherwise invalid addresses.
function bech32Encode(hrp, symbols, checksumConstant) {
    const codes = Array.from(hrp, (ch) => ch.charCodeAt(0));
    const expanded = [...codes.map((code) => code >> 5), 0, ...codes.map((code) => code & 31)];
    const mod = bech32Polymod([...expanded, ...symbols, 0, 0, 0, 0, 0, 0]) ^ checksumConstant;
    const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
    return `${hrp}1${[...symbols, ...checksum].map((value) => BECH32_CHARSET[value]).join('')}`;
}

// Regroup bytes into 5-bit symbols through a bit string: slow, but a
// different method from a shift register, so the two cannot share a bug.
function toSymbols(program) {
    const bits = Array.from(program, (byte) => byte.toString(2).padStart(8, '0')).join('');
    const padded = bits.padEnd(Math.ceil(bits.length / 5) * 5, '0');
    return (padded.match(/.{5}/g) || []).map((group) => parseInt(group, 2));
}

function segwitEncode(hrp, version, program, checksumConstant) {
    return bech32Encode(hrp, [version, ...toSymbols(program)], checksumConstant);
}

function witnessScriptHex(version, program) {
    const opcode = version === 0 ? 0x00 : 0x50 + version;
    return Buffer.concat([Buffer.from([opcode, program.length]), program]).toString('hex');
}

function splitWitnessScript(scriptHex) {
    const script = Buffer.from(scriptHex, 'hex');
    return { version: script[0] === 0 ? 0 : script[0] - 0x50, program: script.subarray(2) };
}

function expectedWitnessType(version, length) {
    if (version === 0) return length === 20 ? 'p2wpkh' : 'p2wsh';
    return version === 1 && length === 32 ? 'p2tr' : 'witness_unknown';
}

// Reproducible "random" bytes: a failure must be repeatable, so no Math.random().
function deterministicBytes(label, length) {
    const blocks = [];
    for (let i = 0; i * 32 < length; i++) blocks.push(sha256(Buffer.from(`${label}/${i}`)));
    return Buffer.concat(blocks).subarray(0, length);
}

function replaceAt(text, index, replacement) {
    return text.slice(0, index) + replacement + text.slice(index + 1);
}

// ---------------------------------------------------------------------------
// Assertions shared by the groups below.
// ---------------------------------------------------------------------------
function assertAccepted(address, scriptHex, type) {
    const decoded = decodeAddress(address);
    assert.ok(decoded, `valid address rejected: ${address}`);
    assert.deepStrictEqual(Object.keys(decoded).sort(), ['script', 'type'], `result shape for ${address}`);
    assert.ok(Buffer.isBuffer(decoded.script), `script must be a Buffer for ${address}`);
    assert.strictEqual(decoded.script.toString('hex'), scriptHex, `scriptPubKey of ${address}`);
    assert.strictEqual(decoded.type, type, `type of ${address}`);
    assert.strictEqual(isValidBtcAddress(address), true, `isValidBtcAddress(${address})`);
    assert.strictEqual(addressToScript(address).toString('hex'), scriptHex, `addressToScript(${address})`);
}

function assertRejected(address, why) {
    assert.strictEqual(decodeAddress(address), null, `decodeAddress must return null: ${why}`);
    assert.strictEqual(isValidBtcAddress(address), false, `isValidBtcAddress must be false: ${why}`);
    assert.strictEqual(addressToScript(address), null, `addressToScript must return null: ${why}`);
}

// ---------------------------------------------------------------------------
// Groups.
// ---------------------------------------------------------------------------
function testBipVectors() {
    for (const [address, scriptHex, type] of BIP350_VALID_MAINNET) assertAccepted(address, scriptHex, type);
    for (const [address] of BIP350_VALID_TESTNET) assertRejected(address, `testnet ${address}`);
    for (const [address, reason] of BIP350_INVALID) assertRejected(address, `BIP350 "${reason}" ${address}`);
    for (const [address, reason] of BIP173_INVALID) assertRejected(address, `BIP173 "${reason}" ${address}`);
    for (const [address] of BIP173_SUPERSEDED) assertRejected(address, `Bech32 checksum on v1+ ${address}`);
    for (const text of BIP_GENERIC_STRINGS) assertRejected(text, `not a segwit address ${JSON.stringify(text)}`);

    // BIP173 "Examples". The BIP prints the P2WPKH script next to the uppercase
    // form of this address, and the P2WSH script next to its testnet twin; the
    // P2WSH program is also re-derived here from the BIP's key and script.
    assertAccepted(BIP173_MAINNET_P2WPKH, BIP350_VALID_MAINNET[0][1], 'p2wpkh');
    assert.strictEqual(BIP173_MAINNET_P2WPKH, BIP350_VALID_MAINNET[0][0].toLowerCase());
    const keyChecksig = Buffer.concat([Buffer.from([0x21]), Buffer.from(BIP173_PUBKEY, 'hex'), Buffer.from([0xac])]);
    const p2wshScript = `0020${sha256(keyChecksig).toString('hex')}`;
    assert.strictEqual(p2wshScript, BIP350_VALID_TESTNET[0][1], 'premise: SHA256(key OP_CHECKSIG) is the BIP program');
    assert.strictEqual(BIP173_TESTNET_P2WSH, BIP350_VALID_TESTNET[0][0]);
    assertAccepted(BIP173_MAINNET_P2WSH, p2wshScript, 'p2wsh');
    assertRejected(BIP173_TESTNET_P2WPKH, 'testnet P2WPKH example');
    assertRejected(BIP173_TESTNET_P2WSH, 'testnet P2WSH example');
}

function testEncodersMatchPublishedVectors() {
    for (const [address, scriptHex] of [...BIP350_VALID_MAINNET, ...BIP350_VALID_TESTNET]) {
        const { version, program } = splitWitnessScript(scriptHex);
        const constant = version === 0 ? BECH32_CONST : BECH32M_CONST;
        const encoded = segwitEncode(address.slice(0, 2).toLowerCase(), version, program, constant);
        assert.strictEqual(encoded, address.toLowerCase(), 'test encoder must reproduce the BIP350 address');
        assert.strictEqual(witnessScriptHex(version, program), scriptHex, 'test script builder must match BIP350');
    }
    for (const [address, scriptHex] of BIP173_SUPERSEDED) {
        const { version, program } = splitWitnessScript(scriptHex);
        const encoded = segwitEncode('bc', version, program, BECH32_CONST);
        assert.strictEqual(encoded, address.toLowerCase(), 'test encoder must reproduce the BIP173 address');
    }
    assert.strictEqual(base58CheckEncode(0x00, Buffer.from(KNOWN_P2PKH_SCRIPT.slice(6, 46), 'hex')), KNOWN_P2PKH);
    assert.strictEqual(base58CheckEncode(0x05, Buffer.from(KNOWN_P2SH_SCRIPT.slice(4, 44), 'hex')), KNOWN_P2SH);
}

function testBase58Check() {
    assertAccepted(KNOWN_P2PKH, KNOWN_P2PKH_SCRIPT, 'p2pkh');
    assertAccepted(KNOWN_P2SH, KNOWN_P2SH_SCRIPT, 'p2sh');
    assertRejected('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb', 'P2PKH with its last character changed');
    assertRejected('3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLz', 'P2SH with its last character changed');
    // Refused for its network (version 0x6f), not for a broken checksum.
    assert.strictEqual(base58CheckEncode(0x6f, Buffer.from('243f1394f44554f4ce3fd68649c19adc483ce924', 'hex')), TESTNET_P2PKH,
        'premise: a well-formed testnet address');
    assertRejected(TESTNET_P2PKH, 'testnet P2PKH');

    // Leading '1' characters are leading zero bytes, one for one.
    const zeroHashAddress = base58CheckEncode(0x00, Buffer.alloc(20));
    assert.strictEqual(zeroHashAddress, '1111111111111111111114oLvT2');
    assertAccepted(zeroHashAddress, `76a914${'00'.repeat(20)}88ac`, 'p2pkh');
    assertRejected(zeroHashAddress.slice(1), 'one leading zero byte missing (24 bytes)');
    assertRejected(`1${zeroHashAddress}`, 'one leading zero byte too many (26 bytes)');
    assertRejected(`1${KNOWN_P2SH}`, 'P2SH payload with an extra leading zero byte');
    assertRejected(KNOWN_P2PKH.slice(1), 'P2PKH without its version byte');

    // Only version 0x00 (P2PKH) and 0x05 (P2SH) are Bitcoin mainnet; a correct
    // checksum does not make another network's address acceptable.
    const hash = deterministicBytes('base58 hash', 20);
    for (let version = 0; version < 256; version++) {
        const address = base58CheckEncode(version, hash);
        if (version === 0x00) assertAccepted(address, `76a914${hash.toString('hex')}88ac`, 'p2pkh');
        else if (version === 0x05) assertAccepted(address, `a914${hash.toString('hex')}87`, 'p2sh');
        else assertRejected(address, `Base58Check version 0x${version.toString(16)}`);
    }

    // The payload must be exactly 25 bytes even when the checksum is right
    // (32 bytes with version 0x80 is the shape of a WIF private key).
    for (const [version, length] of [[0x00, 19], [0x00, 21], [0x05, 19], [0x05, 21], [0x00, 0], [0x80, 32]]) {
        const address = base58CheckEncode(version, deterministicBytes('odd length', length));
        assertRejected(address, `Base58Check payload of ${length + 5} bytes`);
    }
}

function testTypoRejection() {
    // Base58Check: a 32-bit checksum, so every single-character substitution of
    // these two fixed addresses is expected (and here verified) to be caught.
    for (const address of [KNOWN_P2PKH, KNOWN_P2SH]) {
        for (let i = 0; i < address.length; i++) {
            for (const ch of `${BASE58_ALPHABET}0OIl+/ _`) {
                if (ch === address[i]) continue;
                const typo = replaceAt(address, i, ch);
                assert.strictEqual(decodeAddress(typo), null, `Base58 typo accepted: ${typo}`);
            }
        }
    }

    // Bech32 and Bech32m GUARANTEE detection of up to four substituted
    // characters, and no string is valid under both checksums, so no single
    // substitution in the data part may ever decode. That includes characters
    // outside the charset ('b', 'i', 'o', '1', ...): none may be read as a symbol.
    for (const address of [BIP173_MAINNET_P2WPKH, BIP173_MAINNET_P2WSH, BIP350_VALID_MAINNET[4][0]]) {
        for (let i = 3; i < address.length; i++) {
            for (const ch of `${BECH32_CHARSET}bio1BIO-_ `) {
                if (ch === address[i]) continue;
                const typo = replaceAt(address, i, ch);
                assert.strictEqual(decodeAddress(typo), null, `Bech32 typo accepted: ${typo}`);
            }
        }
        assertRejected(address.slice(0, -1), `last character dropped from ${address}`);
        assertRejected(`${address}q`, `character appended to ${address}`);
        assertRejected(` ${address}`, 'leading space (decodeAddress does not trim)');
        assertRejected(`${address}\n`, 'trailing newline (decodeAddress does not trim)');
    }
    assertRejected(` ${KNOWN_P2PKH}`, 'Base58 with a leading space');
    assertRejected(`${KNOWN_P2SH}\n`, 'Base58 with a trailing newline');
}

function testSegwitCase() {
    const lower = BIP173_MAINNET_P2WPKH;
    const upper = lower.toUpperCase();
    assertAccepted(upper, BIP350_VALID_MAINNET[0][1], 'p2wpkh');
    assertRejected(`BC1${lower.slice(3)}`, 'uppercase prefix, lowercase data');
    assertRejected(`bc1${upper.slice(3)}`, 'lowercase prefix, uppercase data');
    assertRejected(`Bc1${lower.slice(3)}`, 'mixed-case prefix');
    assertRejected(replaceAt(lower, 10, lower[10].toUpperCase()), 'one uppercase letter in a lowercase address');

    // toLowerCase() folds U+212A (Kelvin sign) to 'k'. A decoder that folds
    // case before checking for ASCII would accept this look-alike string.
    const kelvin = upper.replace('K', '\u212a');
    assert.notStrictEqual(kelvin, upper, 'premise: the address contains a K');
    assert.strictEqual(kelvin.toLowerCase(), lower, 'premise: the Kelvin sign lower-cases to k');
    assertRejected(kelvin, 'non-ASCII look-alike character');
    assert.strictEqual(normalizeAddress(kelvin), kelvin, 'a look-alike string must not be "repaired"');
}

function testSegwitRoundTrips() {
    // Every witness version with every program length around the legal range.
    for (let version = 0; version <= 16; version++) {
        for (let length = 1; length <= 41; length++) {
            const program = deterministicBytes(`program v${version}`, length);
            const right = version === 0 ? BECH32_CONST : BECH32M_CONST;
            const wrong = version === 0 ? BECH32M_CONST : BECH32_CONST;
            const address = segwitEncode('bc', version, program, right);
            const legal = version === 0 ? (length === 20 || length === 32) : (length >= 2 && length <= 40);
            if (!legal) {
                assertRejected(address, `v${version} program of ${length} bytes`);
                continue;
            }
            assertAccepted(address, witnessScriptHex(version, program), expectedWitnessType(version, length));
            assertAccepted(address.toUpperCase(), witnessScriptHex(version, program), expectedWitnessType(version, length));
            assertRejected(segwitEncode('bc', version, program, wrong), `v${version} with the other checksum constant`);
            assertRejected(segwitEncode('tb', version, program, right), `v${version} on testnet`);
            assertRejected(segwitEncode('bcrt', version, program, right), `v${version} on regtest`);
        }
    }
    // Five bits can spell versions 17..31, which do not exist.
    for (let version = 17; version < 32; version++) {
        const program = deterministicBytes('no such version', 32);
        assertRejected(segwitEncode('bc', version, program, BECH32M_CONST), `witness version ${version} (Bech32m)`);
        assertRejected(segwitEncode('bc', version, program, BECH32_CONST), `witness version ${version} (Bech32)`);
    }

    // A real "witness_unknown" (not a BIP vector): the pay-to-anchor script
    // OP_1 <4e73>, which anyone can spend. It decodes, as BIP350 requires, but
    // it shows why a caller must not treat this type as a place to be paid.
    assertAccepted('bc1pfeessrawgf', '51024e73', 'witness_unknown');
}

function testSegwitPadding() {
    for (const [version, constant] of [[0, BECH32_CONST], [1, BECH32M_CONST]]) {
        // A 32-byte program takes 52 symbols, and the last one ends in four
        // padding bits. They must be zero: otherwise sixteen different strings,
        // each with a correct checksum, would all name the same script.
        const padded = toSymbols(deterministicBytes('padding', 32));
        assert.strictEqual(padded.length, 52, 'premise: 32 bytes are 52 symbols');
        assert.ok(decodeAddress(bech32Encode('bc', [version, ...padded], constant)), 'premise: valid before tampering');
        for (const paddingBits of [1, 2, 4, 8, 15]) {
            const tampered = [...padded.slice(0, -1), padded[51] | paddingBits];
            assertRejected(bech32Encode('bc', [version, ...tampered], constant), `v${version} with padding bits ${paddingBits}`);
        }

        // A 20-byte program fills its 32 symbols exactly. One more all-zero
        // symbol is five bits of padding: a second spelling of the same script.
        const exact = toSymbols(deterministicBytes('padding', 20));
        assert.strictEqual(exact.length, 32, 'premise: 20 bytes are 32 symbols');
        assert.ok(decodeAddress(bech32Encode('bc', [version, ...exact], constant)), 'premise: valid before tampering');
        assertRejected(bech32Encode('bc', [version, ...exact, 0], constant), `v${version} with a whole padding symbol`);
    }
}

function testGarbageNeverThrows() {
    const hostile = { toString() { throw new Error('toString must not be called'); } };
    const trap = new Proxy({}, { get() { throw new Error('property access must not happen'); } });
    const nonStrings = [
        undefined, null, true, false, 0, 1, -1, 1.5, NaN, Infinity, 12345, 10n, Symbol('address'),
        {}, [], [KNOWN_P2PKH], () => KNOWN_P2PKH, new String(KNOWN_P2PKH), Buffer.from(KNOWN_P2PKH),
        new Date(0), /bc1/, new Map(), Object.create(null), hostile, trap,
    ];
    nonStrings.forEach((value, i) => {
        assertRejected(value, `non-string #${i}`);
        assert.strictEqual(normalizeAddress(value), '', `normalizeAddress of non-string #${i}`);
        assert.strictEqual(maskAddress(value), '', `maskAddress of non-string #${i}`);
    });

    const strings = [
        '', ' ', '\0', '1', '3', '11', 'bc', 'bc1', 'BC1', 'bc1q', 'bc11', 'bc1qqqqqq', '1bc1', 'not an address',
        '0xAbC123', '1short', 'bc1' + 'q'.repeat(87), 'bc1' + 'q'.repeat(88), '1'.repeat(25), '1'.repeat(90),
        '1'.repeat(91), 'z'.repeat(90), 'z'.repeat(91), '\0'.repeat(40), 'bc1q\0', '\ud835\udc00'.repeat(20),
        '\ud800', '\udfff'.repeat(30), '\u202e' + KNOWN_P2PKH, KNOWN_P2PKH + '\u200b', '\uff11' + KNOWN_P2PKH.slice(1),
        KNOWN_P2PKH.toLowerCase(), KNOWN_P2PKH.toUpperCase(), `${KNOWN_P2PKH}${KNOWN_P2PKH}`,
        `bitcoin:${KNOWN_P2PKH}`, `${BIP173_MAINNET_P2WPKH}?amount=1`, '__proto__', 'constructor',
    ];
    strings.forEach((value, i) => {
        assertRejected(value, `garbage string #${i}`);
        assert.strictEqual(typeof normalizeAddress(value), 'string', `normalizeAddress of garbage string #${i}`);
        assert.match(maskAddress(value), /^[\x20-\x7e]*$/, `maskAddress of garbage string #${i} must be printable`);
    });
}

function testLongInputsAreRejectedEarly() {
    // No address is longer than 90 characters, so longer input must be refused
    // before any decoding work. Without that guard, big-number Base58 decoding
    // of the first string alone takes seconds; with it, microseconds. The best
    // of three runs is judged, so that a stalled machine cannot fail the test.
    const longBase58 = 'z'.repeat(100000);
    const longBech32 = `bc1q${'q'.repeat(100000)}`;
    const timedRun = () => {
        const started = process.hrtime.bigint();
        assert.strictEqual(decodeAddress(longBase58), null, '100,000 Base58 characters');
        assert.strictEqual(decodeAddress(longBech32), null, '100,000 Bech32 characters');
        assert.strictEqual(normalizeAddress(` ${longBase58} `), longBase58);
        assert.strictEqual(normalizeAddress(longBech32.toUpperCase()), longBech32.toUpperCase());
        return Number(process.hrtime.bigint() - started) / 1e6;
    };
    const bestMs = Math.min(timedRun(), timedRun(), timedRun());
    assert.ok(bestMs < 500, `over-long input must be rejected early, took ${bestMs.toFixed(0)} ms`);
    assertRejected(longBase58, 'over-long Base58');
    assertRejected(longBech32, 'over-long Bech32');
    assert.strictEqual(maskAddress(longBase58), 'zzzzzz...zzzz');
}

function testNormalizeAddress() {
    const upper = BIP350_VALID_MAINNET[0][0];
    assert.strictEqual(normalizeAddress(upper), BIP173_MAINNET_P2WPKH, 'valid uppercase Bech32 is lower-cased');
    assert.strictEqual(normalizeAddress(`  ${upper}\r\n`), BIP173_MAINNET_P2WPKH, 'trimmed, then lower-cased');
    assert.strictEqual(normalizeAddress('BC1SW50QGDZ25J'), 'bc1sw50qgdz25j', 'valid uppercase Bech32m is lower-cased');
    assert.strictEqual(normalizeAddress(`\t${BIP173_MAINNET_P2WPKH} `), BIP173_MAINNET_P2WPKH, 'lowercase is only trimmed');
    assert.strictEqual(isValidBtcAddress(normalizeAddress(`  ${upper}  `)), true, 'normalized form is valid');

    // Base58 is case-sensitive: lower-casing it would name a different (or no) address.
    assert.strictEqual(normalizeAddress(`  ${KNOWN_P2PKH}\n`), KNOWN_P2PKH);
    assert.strictEqual(normalizeAddress(KNOWN_P2SH), KNOWN_P2SH);

    // Anything that is not a valid mainnet Bech32 address is trimmed and left alone.
    const untouched = [
        'HELLO WORLD',
        BIP173_TESTNET_P2WPKH.toUpperCase(),
        'BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T5',
        `BC1${BIP173_MAINNET_P2WPKH.slice(3)}`,
        'BC1SW50QA3JX3S',
        '',
    ];
    for (const text of untouched) {
        assert.strictEqual(normalizeAddress(` ${text} `), text, `must only be trimmed: ${text}`);
    }
    for (const text of [`  ${upper} `, KNOWN_P2PKH, ' x ', '']) {
        const once = normalizeAddress(text);
        assert.strictEqual(normalizeAddress(once), once, 'normalizeAddress must be idempotent');
    }
}

function testMaskAddress() {
    assert.strictEqual(maskAddress(BIP173_MAINNET_P2WPKH), 'bc1qw5...f3t4');
    assert.strictEqual(maskAddress(KNOWN_P2PKH), '1A1zP1...vfNa');
    assert.strictEqual(maskAddress(KNOWN_P2SH), '3J98t1...WNLy');
    assert.strictEqual(maskAddress('abcdefghijklm'), 'abcdef...jklm', '13 characters is the shortest masked form');
    assert.strictEqual(maskAddress('abcdefghijkl'), '***', '12 characters would be almost fully shown');
    assert.strictEqual(maskAddress('bc1q'), '***');
    assert.strictEqual(maskAddress(''), '***');
    assert.strictEqual(maskAddress('  spaces stay as they are  '), '  spac...re  ');

    // The result goes into log files: whatever the input, it must stay on one
    // line and must not carry control or non-ASCII characters.
    assert.strictEqual(maskAddress('\n\r\t\u001b[0mmmmmmmmm\u2028\0\u0007\u00e9'), '????[0...????');
    assert.strictEqual(maskAddress(`${KNOWN_P2PKH}\n[ERROR] forged line`), '1A1zP1...line');
}

// A pool can repeat the address it was given in what it says. Before such text
// goes into the log, the address in it is shortened like everywhere else.
function testMaskAddressIn() {
    const short = maskAddress(KNOWN_P2PKH);
    assert.strictEqual(maskAddressIn(`Unauthorized worker ${KNOWN_P2PKH}.rig1`, KNOWN_P2PKH), `Unauthorized worker ${short}.rig1`);
    // Every occurrence, whatever the case: a bech32 address may be written in capitals.
    const segwit = BIP173_MAINNET_P2WPKH.toLowerCase();
    assert.strictEqual(maskAddressIn(`${segwit}, ${segwit.toUpperCase()} and ${segwit}`, segwit),
        `${maskAddress(segwit)}, ${maskAddress(segwit)} and ${maskAddress(segwit)}`);
    assert.strictEqual(maskAddressIn(KNOWN_P2PKH, KNOWN_P2PKH), short);
    // Text without the address comes back as it is; so does what is not text.
    assert.strictEqual(maskAddressIn('Pool maintenance at noon', KNOWN_P2PKH), 'Pool maintenance at noon');
    for (const value of [undefined, null, 42, true]) assert.strictEqual(maskAddressIn(value, KNOWN_P2PKH), value);
    // Without a full address there is nothing to look for. A few characters
    // are no address: looking for them would take ordinary words apart.
    for (const address of ['', 'a', 'bc1q', 'abcdefghijkl', undefined, null, 42]) {
        assert.strictEqual(maskAddressIn('a banana for bc1q abcdefghijkl', address), 'a banana for bc1q abcdefghijkl', String(address));
    }
    // Characters that mean something in a pattern are plain text here.
    assert.strictEqual(maskAddressIn('a.b.c.d.e.f.g.h and axbxcxdxexfxgxh', 'a.b.c.d.e.f.g.h'),
        `${maskAddress('a.b.c.d.e.f.g.h')} and axbxcxdxexfxgxh`);
    assert.strictEqual(maskAddressIn('($&)[^$].*+?{1}|\\ twice ($&)[^$].*+?{1}|\\', '($&)[^$].*+?{1}|\\'), '($&)[^...1}|\\ twice ($&)[^...1}|\\');

    // What a pool says is cut to a fixed length. An address that is cut off
    // where the text ends shows no more of itself than the short form does.
    const cut = (length) => `Invalid address ${KNOWN_P2PKH.slice(0, length)}`;
    for (const length of [33, 20, 7]) {
        assert.strictEqual(maskAddressIn(`${cut(length)}...`, KNOWN_P2PKH), 'Invalid address 1A1zP1...', `${length} characters are left`);
        assert.strictEqual(maskAddressIn(cut(length), KNOWN_P2PKH), 'Invalid address 1A1zP1...', `${length} characters, cut without dots`);
    }
    // Six characters or fewer: the short form shows as many.
    for (const length of [6, 3, 0]) {
        assert.strictEqual(maskAddressIn(`${cut(length)}...`, KNOWN_P2PKH), `${cut(length)}...`, String(length));
        assert.strictEqual(maskAddressIn(cut(length), KNOWN_P2PKH), cut(length), `${length}, without dots`);
    }
    // Only where the text ends. Elsewhere, a part of an address is ordinary text.
    const partly = `${KNOWN_P2PKH.slice(0, 20)} is not all of it`;
    assert.strictEqual(maskAddressIn(partly, KNOWN_P2PKH), partly);
    // A whole one and a cut one, in capitals or not; and the result is stable.
    assert.strictEqual(maskAddressIn(`${KNOWN_P2PKH}, ${KNOWN_P2PKH.slice(0, 12)}...`, KNOWN_P2PKH), `${short}, 1A1zP1...`);
    assert.strictEqual(maskAddressIn(`for ${segwit.toUpperCase().slice(0, 30)}...`, segwit), `for ${segwit.slice(0, 6)}...`);
    const once = maskAddressIn(`${cut(33)}...`, KNOWN_P2PKH);
    assert.strictEqual(maskAddressIn(once, KNOWN_P2PKH), once);
    assert.strictEqual(maskAddressIn(`ends with ${short}`, KNOWN_P2PKH), `ends with ${short}`);
    // Text that changes length in small letters must not move the cut.
    assert.strictEqual(maskAddressIn(`\u0130\u0130\u0130 ${KNOWN_P2PKH.slice(0, 10)}`, KNOWN_P2PKH), '\u0130\u0130\u0130 1A1zP1...');
}

function testScriptCopies() {
    for (const [address, scriptHex] of [[KNOWN_P2PKH, KNOWN_P2PKH_SCRIPT], BIP350_VALID_MAINNET[4]]) {
        const first = addressToScript(address);
        // Scripts reach the worker by structured clone, which copies the whole
        // backing ArrayBuffer: it must hold this script and nothing else.
        assert.strictEqual(first.buffer.byteLength, first.length, 'script must own exact-size memory');
        first.fill(0xff);
        assert.strictEqual(addressToScript(address).toString('hex'), scriptHex, 'addressToScript must return a fresh copy');

        const decoded = decodeAddress(address);
        decoded.script.fill(0xee);
        decoded.type = 'tampered';
        assert.strictEqual(decodeAddress(address).script.toString('hex'), scriptHex, 'decodeAddress must not share its Buffer');
        assert.notStrictEqual(decodeAddress(address).type, 'tampered', 'decodeAddress must not share its result object');
    }
}

// A block reward may only go to an address kind that has owners. Every valid
// address is either a payout address or of type witness_unknown, never both.
function testPayoutAddresses() {
    for (const [address, , type] of BIP350_VALID_MAINNET) {
        assert.strictEqual(isValidBtcAddress(address), true, `premise: ${address} is valid`);
        assert.strictEqual(isPayoutAddress(address), type !== 'witness_unknown', `${type} ${address}`);
    }
    for (const address of [KNOWN_P2PKH, KNOWN_P2SH, BIP173_MAINNET_P2WPKH, BIP173_MAINNET_P2WSH]) {
        assert.strictEqual(isPayoutAddress(address), true, address);
    }
    // Pay-to-anchor: a real, valid mainnet address that anyone can spend.
    assert.strictEqual(isValidBtcAddress('bc1pfeessrawgf'), true, 'premise: the anchor address is well-formed');
    assert.strictEqual(decodeAddress('bc1pfeessrawgf').type, 'witness_unknown');
    assert.strictEqual(isPayoutAddress('bc1pfeessrawgf'), false, 'anyone could spend a reward sent to an anchor');
    // Every witness version above 1, and version 1 with a length other than 32.
    for (let version = 1; version <= 16; version++) {
        for (const length of [2, 20, 32, 40]) {
            const address = segwitEncode('bc', version, Buffer.alloc(length, version), BECH32M_CONST);
            assert.strictEqual(isValidBtcAddress(address), true, `premise: v${version}/${length} is valid`);
            assert.strictEqual(isPayoutAddress(address), version === 1 && length === 32, `v${version}/${length} ${address}`);
        }
    }
    // What is not an address at all is not a payout address either, and never throws.
    for (const [address] of [...BIP350_INVALID, ...BIP350_VALID_TESTNET]) {
        assert.strictEqual(isPayoutAddress(address), false, address);
    }
    for (const junk of ['', ' ', 'typo', null, undefined, 42, {}, [], Symbol('x'), Buffer.from('1A1z')]) {
        assert.doesNotThrow(() => isPayoutAddress(junk));
        assert.strictEqual(isPayoutAddress(junk), false);
    }
}

module.exports = function run() {
    testEncodersMatchPublishedVectors();
    testBipVectors();
    testBase58Check();
    testTypoRejection();
    testSegwitCase();
    testSegwitRoundTrips();
    testSegwitPadding();
    testGarbageNeverThrows();
    testLongInputsAreRejectedEarly();
    testNormalizeAddress();
    testMaskAddress();
    testMaskAddressIn();
    testScriptCopies();
    testPayoutAddresses();

    process.stdout.write('  btc-address: BIP173/BIP350 vectors, Base58Check, v0-v16 round trips, typo and garbage rejection passed\n');
};
