const assert = require('assert');
const {
    sha256d,
    reverseBuffer,
    swapEndian32,
    encodeExtraNonce2,
    buildBlockHeader,
    computeMerkleRoot,
    difficultyToTarget,
    targetToDifficulty,
    nbitsToTarget,
    hashToBigInt,
    sha256,
    DIFF1_TARGET,
    MAX_HASH,
} = require('../lib/hash-utils');

// Independent helpers (NOT the module's) so the buildBlockHeader test is non-circular.
function indieReverse(buf) {
    return Buffer.from(buf).reverse();
}
function indieSwap32(buf) {
    const r = Buffer.alloc(buf.length);
    for (let i = 0; i < buf.length; i += 4) {
        r[i] = buf[i + 3];
        r[i + 1] = buf[i + 2];
        r[i + 2] = buf[i + 1];
        r[i + 3] = buf[i];
    }
    return r;
}

module.exports = function run() {
    // Known-answer vector: Bitcoin block #125552 (the canonical block-hashing example).
    const rawHeaderHex =
        '01000000' +
        '81cd02ab7e569e8bcd9317e2fe99f2de44d49ab2b8851ba4a308000000000000' +
        'e320b6c2fffc8d750423db8b1eb942ae710e951ed797f7affc8892b0f1fc122b' +
        'c7f5d74d' +
        'f2b9441a' +
        '42a14695';
    const knownHash = '00000000000000001e8d6829a8a21adc5d38d0a473b144b6765798e61f98bd1d';
    const raw = Buffer.from(rawHeaderHex, 'hex');
    assert.strictEqual(raw.length, 80, 'raw header must be 80 bytes');

    // 1) sha256d + reverseBuffer reproduce the published block hash (proves the
    //    hashing + comparison byte order is correct).
    assert.strictEqual(
        reverseBuffer(sha256d(raw)).toString('hex'),
        knownHash,
        'sha256d(header) reversed must equal the published block hash'
    );

    // 2) buildBlockHeader reassembles the EXACT raw header from Stratum-format
    //    fields derived with independent reverse/swap helpers (non-circular).
    const fields = {
        version: indieReverse(raw.subarray(0, 4)),
        prevHash: indieSwap32(raw.subarray(4, 36)),
        merkleRoot: raw.subarray(36, 68),
        ntime: indieReverse(raw.subarray(68, 72)),
        nbits: indieReverse(raw.subarray(72, 76)),
        nonce: raw.readUInt32LE(76),
    };
    const built = buildBlockHeader(fields);
    assert.strictEqual(built.toString('hex'), rawHeaderHex, 'buildBlockHeader must reproduce the raw header');
    assert.strictEqual(
        reverseBuffer(sha256d(built)).toString('hex'),
        knownHash,
        'assembled header must hash to the block hash'
    );

    // 3) swapEndian32 is its own inverse per 4-byte word.
    const pv = raw.subarray(4, 36);
    assert.strictEqual(swapEndian32(swapEndian32(pv)).toString('hex'), pv.toString('hex'), 'swapEndian32 self-inverse');

    // 4) encodeExtraNonce2 — coinbase build and submit paths share this encoder.
    assert.strictEqual(encodeExtraNonce2(1, 4).toString('hex'), '00000001');
    assert.strictEqual(encodeExtraNonce2(258, 2).toString('hex'), '0102');
    assert.strictEqual(encodeExtraNonce2(0x010203, 3).toString('hex'), '010203');
    assert.strictEqual(encodeExtraNonce2(0, 8).toString('hex'), '0000000000000000');
    assert.strictEqual(encodeExtraNonce2(0x0102030405060708n, 8).toString('hex'), '0102030405060708');

    assert.strictEqual(difficultyToTarget(1), DIFF1_TARGET);
    assert.strictEqual(difficultyToTarget(10000), DIFF1_TARGET / 10000n);
    assert.strictEqual(difficultyToTarget(0.5), DIFF1_TARGET * 2n);
    assert.strictEqual(difficultyToTarget(1e-8), DIFF1_TARGET * 100000000n);
    assert.strictEqual(difficultyToTarget(1.25), DIFF1_TARGET * 4n / 5n);
    assert.strictEqual(difficultyToTarget(Number.MIN_VALUE), (1n << 256n) - 1n);
    assert.strictEqual(difficultyToTarget(Number.MAX_VALUE), 0n);
    for (const invalid of [0, -1, NaN, Infinity]) {
        assert.throws(() => difficultyToTarget(invalid), RangeError);
    }

    // 5) computeMerkleRoot: no branch == sha256d(coinbase); one branch folds right.
    const cb = Buffer.from('deadbeefcafe', 'hex');
    assert.strictEqual(computeMerkleRoot(cb, []).toString('hex'), sha256d(cb).toString('hex'));
    const branch = Buffer.alloc(32, 0xab);
    const expected = sha256d(Buffer.concat([sha256d(cb), branch]));
    assert.strictEqual(computeMerkleRoot(cb, [branch]).toString('hex'), expected.toString('hex'));

    // Actual Stratum job + accepted submission, published in the protocol docs:
    // https://bitcointalk.org/index.php?topic=557866.0
    // This checks wire byte order without deriving fields from a raw header.
    const stratumCoinbase = Buffer.from(
        '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff20020862062f503253482f04b8864e5008' +
        '08000002' + '00000001' +
        '072f736c7573682f000000000100f2052a010000001976a914d23fcdf86f7e756a64a7a9688ef9903327048ed988ac00000000', 'hex');
    const stratumHeader = buildBlockHeader({
        version: Buffer.from('00000002', 'hex'),
        prevHash: Buffer.from('4d16b6f85af6e2198f44ae2a6de67f78487ae5611b77c6c0440b921e00000000', 'hex'),
        merkleRoot: computeMerkleRoot(stratumCoinbase, []),
        ntime: Buffer.from('504e86ed', 'hex'),
        nbits: Buffer.from('1c2ac4af', 'hex'),
        nonce: 0xb2957c02,
    });
    assert.strictEqual(reverseBuffer(sha256d(stratumHeader)).toString('hex'),
        '000000002076870fe65a2b6eeed84fa892c0db924f1482243a6247d931dcab32');

    // 6) sha256 one-shot path equals the classic streaming path (NIST "abc" vector).
    assert.strictEqual(sha256(Buffer.from('abc')).toString('hex'),
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.strictEqual(sha256(Buffer.alloc(0)).toString('hex'),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.ok(Buffer.isBuffer(sha256d(raw)), 'digests are Buffers, not hex strings');

    // 7) hashToBigInt reads the digest as a little-endian number.
    assert.strictEqual(hashToBigInt(sha256d(raw)), BigInt('0x' + knownHash));
    assert.strictEqual(hashToBigInt(Buffer.alloc(32)), 0n);
    assert.strictEqual(hashToBigInt(Buffer.alloc(32, 0xff)), MAX_HASH);

    // 8) nbitsToTarget: block #125552's bits, the difficulty-1 bits and the edge cases.
    assert.strictEqual(nbitsToTarget(Buffer.from('1d00ffff', 'hex')), DIFF1_TARGET);
    assert.strictEqual(nbitsToTarget(0x1d00ffff), DIFF1_TARGET, 'a uint32 works like the 4 bytes');
    assert.strictEqual(nbitsToTarget(Buffer.from('1a44b9f2', 'hex')),
        BigInt('0x00000000000044b9f20000000000000000000000000000000000000000000000'));
    assert.ok(hashToBigInt(sha256d(raw)) <= nbitsToTarget(Buffer.from('1a44b9f2', 'hex')),
        'block #125552 meets the target its own header declares');
    assert.strictEqual(nbitsToTarget(Buffer.from('1b0404cb', 'hex')),
        BigInt('0x00000000000404cb000000000000000000000000000000000000000000000000'));
    assert.strictEqual(nbitsToTarget(0x207fffff), BigInt('0x7fffff') << 232n, 'regtest limit');
    assert.strictEqual(nbitsToTarget(0x03123456), 0x123456n);
    assert.strictEqual(nbitsToTarget(0x02123456), 0x1234n, 'small exponents shift right');
    assert.strictEqual(nbitsToTarget(0x01123456), 0x12n);
    assert.strictEqual(nbitsToTarget(0x00123456), 0n);
    assert.strictEqual(nbitsToTarget(0x1d800000), 0n, 'a negative target is unusable');
    assert.strictEqual(nbitsToTarget(0x04923456), 0n, 'sign bit set');
    assert.strictEqual(nbitsToTarget(0x1d000000), 0n, 'zero mantissa');
    assert.strictEqual(nbitsToTarget(0xff123456), 0n, 'overflow can never look like an easy target');
    assert.strictEqual(nbitsToTarget(0x21010000), 0n, 'one bit past 256 overflows');
    assert.strictEqual(nbitsToTarget(0x2100ffff), BigInt('0xffff') << 240n, 'the largest that still fits');

    // 9) targetToDifficulty is the display inverse of difficultyToTarget.
    assert.strictEqual(targetToDifficulty(DIFF1_TARGET), 1);
    assert.strictEqual(targetToDifficulty(DIFF1_TARGET / 4n), 4);
    assert.strictEqual(targetToDifficulty(DIFF1_TARGET * 2n), 0.5);
    assert.strictEqual(targetToDifficulty(difficultyToTarget(10000)), 10000);
    assert.strictEqual(targetToDifficulty(0n), Number.MAX_VALUE, 'never Infinity or a division by zero');
    assert.strictEqual(targetToDifficulty(MAX_HASH), 0);

    process.stdout.write('  hash-utils: mainnet + Stratum known answers, encoder, merkle, difficulty and nBits checks passed\n');
};
