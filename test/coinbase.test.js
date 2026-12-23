const assert = require('assert');
const crypto = require('crypto');
const { parseTransactionOutputs, payoutShare } = require('../lib/coinbase');
const { addressToScript } = require('../lib/btc-address');

// ---------------------------------------------------------------------------
// Known answers.
// ---------------------------------------------------------------------------

// Coinbase of the Bitcoin genesis block, written out field by field.
const GENESIS_OUTPUT_SCRIPT =
    '4104' +                                                               // push 65 bytes: uncompressed key
    '678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb6' +
    '49f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5f' +
    'ac';                                                                  // OP_CHECKSIG
const GENESIS = Buffer.from(
    '0100000001' +                                                                // version, 1 input
    '0000000000000000000000000000000000000000000000000000000000000000ffffffff' +  // null prevout
    '4d' +                                                                        // 77-byte input script
    '04ffff001d0104455468652054696d65732030332f4a616e2f32303039204368616e63656c6c6f72206f6e206272696e6b' +
    '206f66207365636f6e64206261696c6f757420666f722062616e6b73' +
    'ffffffff' +                                                                  // sequence
    '0100f2052a01000000' +                                                        // 1 output of 50 BTC
    '43' + GENESIS_OUTPUT_SCRIPT +                                                // 67-byte P2PK script
    '00000000', 'hex');                                                           // locktime
const GENESIS_TXID = '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b';
const GENESIS_ADDRESS = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';

// Coinbase from the Stratum protocol documentation, in the two halves a pool
// sends around the miner's extranonce1 and extranonce2 (also used in
// hash-utils.test.js). https://bitcointalk.org/index.php?topic=557866.0
const STRATUM_COINBASE = Buffer.from(
    '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff20020862062f503253482f04b8864e5008' +
    '08000002' + '00000001' +
    '072f736c7573682f000000000100f2052a010000001976a914d23fcdf86f7e756a64a7a9688ef9903327048ed988ac00000000', 'hex');
const STRATUM_OUTPUT_SCRIPT = '76a914d23fcdf86f7e756a64a7a9688ef9903327048ed988ac';
// The rest of that job's block header, on either side of the merkle root, and
// the hash of the block the documentation reports as accepted. The coinbase is
// the block's only transaction, so its hash is the merkle root.
const STRATUM_HEADER_HEAD = '02000000' + 'f8b6164d19e2f65a2aae448f787fe66d61e57a48c0c6771b1e920b4400000000';
const STRATUM_HEADER_TAIL = 'ed864e50' + 'afc42a1c' + '027c95b2';
const STRATUM_BLOCK_HASH = '000000002076870fe65a2b6eeed84fa892c0db924f1482243a6247d931dcab32';

// Scripts for the forged transactions below.
const TARGET = Buffer.from('0014751e76e8199196d454941c45d1b3a323f1433bd6', 'hex');      // P2WPKH
const POOL_FEE = Buffer.from('a914b472a266d0bd89c13706a4132ccfb16f7c3b9fcb87', 'hex');  // P2SH
// Zero-value OP_RETURN output with a segwit commitment, as real coinbases carry.
const COMMITMENT = Buffer.concat([Buffer.from('6a24aa21a9ed', 'hex'), Buffer.alloc(32, 0x5a)]);
const MAX_AMOUNT = 0x7fffffffffffffffn;

// ---------------------------------------------------------------------------
// Test-local serializer (the library only parses), used to forge transactions.
// ---------------------------------------------------------------------------
const NULL_TXID = Buffer.alloc(32);
const NULL_INDEX = 0xffffffff;

function sha256d(buffer) {
    const once = crypto.createHash('sha256').update(buffer).digest();
    return crypto.createHash('sha256').update(once).digest();
}

// Transaction and block hashes are published byte-reversed.
function reversedHex(hash) {
    return Buffer.from(hash).reverse().toString('hex');
}

function uint32(value) {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value);
    return buffer;
}

function uint64(value) {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(BigInt(value));
    return buffer;
}

// Canonical CompactSize: the shortest form that holds the value.
function varint(value) {
    if (value < 0xfd) return Buffer.from([value]);
    if (value <= 0xffff) return Buffer.concat([Buffer.from([0xfd]), uint32(value).subarray(0, 2)]);
    return Buffer.concat([Buffer.from([0xfe]), uint32(value)]);
}

function serializeInput(input) {
    if (Buffer.isBuffer(input)) return input;
    const { txid = NULL_TXID, index = NULL_INDEX, script = Buffer.from('03a0bb0d', 'hex'), sequence = 0xffffffff } = input;
    return Buffer.concat([txid, uint32(index), varint(script.length), script, uint32(sequence)]);
}

function serializeOutput(output) {
    if (Buffer.isBuffer(output)) return output;
    const [value, script] = output;
    return Buffer.concat([uint64(value), varint(script.length), script]);
}

// Serialize a non-witness transaction; by default a coinbase with one input.
// Raw Buffers among `inputs` / `outputs`, and the two `...Count` overrides, are
// written exactly as given so that malformed data can be forged.
function buildTx({ inputs = [{}], outputs = [], inputCount, outputCount, version = 2, locktime = 0 } = {}) {
    return Buffer.concat([
        uint32(version),
        inputCount || varint(inputs.length),
        ...inputs.map(serializeInput),
        outputCount || varint(outputs.length),
        ...outputs.map(serializeOutput),
        uint32(locktime),
    ]);
}

function summarize(outputs) {
    return outputs.map((output) => [output.value, output.script.toString('hex')]);
}

// Every failure must be an Error with a short, fixed message: the worker logs it.
function assertRejects(fn, pattern, label) {
    assert.throws(fn, (err) => {
        assert.ok(err instanceof Error, `${label}: must throw an Error`);
        assert.match(err.message, pattern, label);
        assert.ok(err.message.length <= 60, `${label}: message must be short`);
        return true;
    }, label);
}

function assertBothReject(tx, pattern, label) {
    assertRejects(() => parseTransactionOutputs(tx), pattern, `parseTransactionOutputs, ${label}`);
    assertRejects(() => payoutShare(tx, TARGET), pattern, `payoutShare, ${label}`);
}

// ---------------------------------------------------------------------------
// Groups.
// ---------------------------------------------------------------------------
function testGenesisCoinbase() {
    assert.strictEqual(reversedHex(sha256d(GENESIS)), GENESIS_TXID, 'premise: the genesis coinbase hex is intact');
    const parsed = parseTransactionOutputs(GENESIS);
    assert.deepStrictEqual(Object.keys(parsed).sort(), ['inputCount', 'isCoinbase', 'outputs']);
    assert.strictEqual(parsed.inputCount, 1);
    assert.strictEqual(parsed.isCoinbase, true);
    assert.strictEqual(parsed.outputs.length, 1);
    assert.deepStrictEqual(Object.keys(parsed.outputs[0]).sort(), ['script', 'value']);
    assert.strictEqual(parsed.outputs[0].value, 5000000000n);
    const script = parsed.outputs[0].script;
    assert.ok(Buffer.isBuffer(script), 'script must be a Buffer');
    assert.strictEqual(script.length, 67);
    assert.strictEqual(script[0], 0x41, 'P2PK starts with the push of a 65-byte key');
    assert.strictEqual(script[66], 0xac, 'P2PK ends with OP_CHECKSIG');
    assert.strictEqual(script.toString('hex'), GENESIS_OUTPUT_SCRIPT);
    assert.deepStrictEqual(payoutShare(GENESIS, script),
        { paid: 5000000000n, total: 5000000000n, ratio: 1, isCoinbase: true });
}

function testStratumCoinbase() {
    const header = Buffer.concat([
        Buffer.from(STRATUM_HEADER_HEAD, 'hex'), sha256d(STRATUM_COINBASE), Buffer.from(STRATUM_HEADER_TAIL, 'hex'),
    ]);
    assert.strictEqual(header.length, 80);
    assert.strictEqual(reversedHex(sha256d(header)), STRATUM_BLOCK_HASH, 'premise: the Stratum coinbase hex is intact');
    const parsed = parseTransactionOutputs(STRATUM_COINBASE);
    assert.strictEqual(parsed.inputCount, 1);
    assert.strictEqual(parsed.isCoinbase, true);
    assert.deepStrictEqual(summarize(parsed.outputs), [[5000000000n, STRATUM_OUTPUT_SCRIPT]]);
    assert.deepStrictEqual(payoutShare(STRATUM_COINBASE, Buffer.from(STRATUM_OUTPUT_SCRIPT, 'hex')),
        { paid: 5000000000n, total: 5000000000n, ratio: 1, isCoinbase: true });
    assert.deepStrictEqual(payoutShare(STRATUM_COINBASE, TARGET),
        { paid: 0n, total: 5000000000n, ratio: 0, isCoinbase: true });
}

function testPayoutShare() {
    const tx = buildTx({ outputs: [[300000000n, TARGET], [6250000n, POOL_FEE], [6250000n, TARGET], [0n, COMMITMENT]] });
    assert.deepStrictEqual(summarize(parseTransactionOutputs(tx).outputs), [
        [300000000n, TARGET.toString('hex')],
        [6250000n, POOL_FEE.toString('hex')],
        [6250000n, TARGET.toString('hex')],
        [0n, COMMITMENT.toString('hex')],
    ]);
    // Two of the three paying outputs go to the target: 98 % of 3.125 BTC.
    assert.deepStrictEqual(payoutShare(tx, TARGET),
        { paid: 306250000n, total: 312500000n, ratio: 0.98, isCoinbase: true });
    assert.deepStrictEqual(payoutShare(tx, POOL_FEE),
        { paid: 6250000n, total: 312500000n, ratio: 0.02, isCoinbase: true });
    assert.deepStrictEqual(payoutShare(tx, COMMITMENT),
        { paid: 0n, total: 312500000n, ratio: 0, isCoinbase: true });

    // Only an exact script match counts: not a prefix, not a longer script,
    // and not the same bytes carried as data inside another script.
    const prefix = TARGET.subarray(0, 21);
    const longer = Buffer.concat([TARGET, Buffer.from([0x61])]);
    const embedded = Buffer.concat([Buffer.from([0x6a, TARGET.length]), TARGET]);
    const lookalikes = buildTx({ outputs: [[1n, prefix], [1n, longer], [1n, embedded], [1n, POOL_FEE]] });
    assert.deepStrictEqual(payoutShare(lookalikes, TARGET), { paid: 0n, total: 4n, ratio: 0, isCoinbase: true });
    for (const other of [prefix, longer, embedded]) {
        assert.strictEqual(payoutShare(tx, other).paid, 0n, 'a look-alike script must not match the target outputs');
        assert.strictEqual(payoutShare(lookalikes, other).paid, 1n, 'each look-alike matches itself only');
    }

    // Every output counts toward the total, whatever its script: value sent to
    // an empty, unspendable or unknown script is still value not paid to the target.
    const elsewhere = [Buffer.alloc(0), Buffer.from('6a', 'hex'), Buffer.from('ff', 'hex')];
    const diverted = buildTx({ outputs: [[1n, TARGET], ...elsewhere.map((script) => [1n, script])] });
    assert.deepStrictEqual(payoutShare(diverted, TARGET), { paid: 1n, total: 4n, ratio: 0.25, isCoinbase: true });
}

function testRatio() {
    // Exact for whole percentages, so a threshold such as 0.98 compares as written.
    for (let percent = 0; percent <= 100; percent++) {
        const tx = buildTx({ outputs: [[BigInt(percent), TARGET], [BigInt(100 - percent), POOL_FEE]] });
        assert.strictEqual(payoutShare(tx, TARGET).ratio, percent / 100, `${percent} %`);
    }

    // Floored to six decimals: the share is never overstated.
    const ratioOf = (outputs) => payoutShare(buildTx({ outputs }), TARGET).ratio;
    assert.strictEqual(ratioOf([[2n, TARGET], [1n, POOL_FEE]]), 0.666666);
    assert.strictEqual(ratioOf([[999999999n, TARGET], [1n, POOL_FEE]]), 0.999999);
    assert.strictEqual(ratioOf([[1n, TARGET], [9999999n, POOL_FEE]]), 0);

    // No precision is lost at the top of the amount range, where Number
    // arithmetic rounds, and the total may need more than 64 bits.
    assert.deepStrictEqual(
        payoutShare(buildTx({ outputs: [[MAX_AMOUNT, TARGET], [MAX_AMOUNT, TARGET], [MAX_AMOUNT, POOL_FEE]] }), TARGET),
        { paid: 2n * MAX_AMOUNT, total: 3n * MAX_AMOUNT, ratio: 0.666666, isCoinbase: true });
    assert.strictEqual(ratioOf([[MAX_AMOUNT - 1n, TARGET], [1n, POOL_FEE]]), 0.999999, 'one satoshi short of all is not 1');
    assert.strictEqual(ratioOf([[MAX_AMOUNT, TARGET]]), 1);

    // Nothing is paid at all: the ratio is 0, not NaN and not a division error.
    assert.deepStrictEqual(payoutShare(buildTx({ outputs: [[0n, TARGET], [0n, COMMITMENT]] }), TARGET),
        { paid: 0n, total: 0n, ratio: 0, isCoinbase: true });
    const noOutputs = buildTx({ outputs: [] });
    assert.deepStrictEqual(parseTransactionOutputs(noOutputs), { inputCount: 1, isCoinbase: true, outputs: [] });
    assert.deepStrictEqual(payoutShare(noOutputs, TARGET), { paid: 0n, total: 0n, ratio: 0, isCoinbase: true });
}

function testAmountRange() {
    assert.strictEqual(parseTransactionOutputs(buildTx({ outputs: [[MAX_AMOUNT, TARGET]] })).outputs[0].value, MAX_AMOUNT);
    // Bitcoin amounts are signed 64-bit integers: a set top bit means a
    // negative amount, which no valid transaction can carry.
    for (const value of [MAX_AMOUNT + 1n, 0xffffffffffffffffn]) {
        assertBothReject(buildTx({ outputs: [[1n, TARGET], [value, TARGET]] }), /^Output value out of range$/, `value ${value}`);
    }
}

function testScriptLengths() {
    // 252 is the last length that fits one byte; 253 and up use 0xfd + uint16.
    for (const length of [0, 1, 75, 252, 253, 254, 255, 256, 300, 10000]) {
        const script = Buffer.alloc(length, 0x51);
        const parsed = parseTransactionOutputs(buildTx({ inputs: [{ script }], outputs: [[1000n, script], [3000n, TARGET]] }));
        assert.strictEqual(parsed.isCoinbase, true, `input script of ${length} bytes`);
        assert.deepStrictEqual(summarize(parsed.outputs),
            [[1000n, script.toString('hex')], [3000n, TARGET.toString('hex')]], `output script of ${length} bytes`);
    }
    const long = Buffer.alloc(300, 0x51);
    const tx = buildTx({ outputs: [[1000n, long], [3000n, TARGET]] });
    assert.ok(tx.includes(Buffer.from('fd2c01', 'hex')), 'premise: a length of 300 is serialized as fd 2c 01');
    assert.deepStrictEqual(payoutShare(tx, long), { paid: 1000n, total: 4000n, ratio: 0.25, isCoinbase: true });
}

function testTruncation() {
    const synthetic = buildTx({
        inputs: [{ script: Buffer.alloc(253, 0x01) }],
        outputs: [[1n, Buffer.alloc(300, 0x51)], [2n, TARGET], [0n, COMMITMENT]],
    });
    for (const tx of [GENESIS, STRATUM_COINBASE, synthetic]) {
        assert.doesNotThrow(() => parseTransactionOutputs(tx));
        // Every proper prefix, including the empty one, is missing something.
        for (let length = 0; length < tx.length; length++) {
            const cut = tx.subarray(0, length);
            assertRejects(() => parseTransactionOutputs(cut), /^Truncated transaction$/, `prefix of ${length} bytes`);
        }
        assertRejects(() => payoutShare(tx.subarray(0, tx.length - 1), TARGET), /^Truncated transaction$/, 'payoutShare');
    }
}

function testTrailingBytes() {
    const tx = buildTx({ outputs: [[1n, TARGET]] });
    for (const extra of ['00', 'ff', '00000000', tx.toString('hex')]) {
        const padded = Buffer.concat([tx, Buffer.from(extra, 'hex')]);
        assertBothReject(padded, /^Trailing bytes after locktime$/, `${extra.length / 2} extra bytes`);
    }
}

function testInputs() {
    const outputs = [[1n, TARGET]];
    assertBothReject(buildTx({ inputs: [], outputs }), /^Transaction has no inputs$/, 'zero inputs');

    // Segwit serialization has a 0x00 marker where the input count belongs.
    // A Stratum coinbase is always the legacy form, so this must not parse.
    const witnessForm = Buffer.concat([
        uint32(2), Buffer.from([0x00, 0x01]),
        varint(1), serializeInput({}),
        varint(1), serializeOutput(outputs[0]),
        Buffer.from([0x01, 0x20]), Buffer.alloc(32),
        uint32(0),
    ]);
    assertBothReject(witnessForm, /^Transaction has no inputs$/, 'witness serialization');

    const realTxid = Buffer.alloc(32, 0xab);
    const cases = [
        ['coinbase', [{}], true],
        ['coinbase with another sequence number', [{ sequence: 0 }], true],
        ['spends a real output', [{ txid: realTxid, index: 0 }], false],
        ['null txid with index 0', [{ index: 0 }], false],
        ['null txid with index 0xfffffffe', [{ index: 0xfffffffe }], false],
        ['real txid with index 0xffffffff', [{ txid: realTxid }], false],
        ['txid null except for its first byte', [{ txid: Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]) }], false],
        ['txid null except for its last byte', [{ txid: Buffer.concat([Buffer.alloc(31), Buffer.from([1])]) }], false],
        ['two null inputs', [{}, {}], false],
        ['a null input after a real one', [{ txid: realTxid, index: 1 }, {}], false],
    ];
    for (const [label, inputs, isCoinbase] of cases) {
        const tx = buildTx({ inputs, outputs });
        const parsed = parseTransactionOutputs(tx);
        assert.strictEqual(parsed.inputCount, inputs.length, label);
        assert.strictEqual(parsed.isCoinbase, isCoinbase, label);
        assert.deepStrictEqual(summarize(parsed.outputs), [[1n, TARGET.toString('hex')]], label);
        assert.deepStrictEqual(payoutShare(tx, TARGET), { paid: 1n, total: 1n, ratio: 1, isCoinbase }, label);
    }
}

function testLimits() {
    const outputs = [[1n, TARGET]];
    const withInputs = (count) => buildTx({ inputs: Array.from({ length: count }, () => ({})), outputs });
    assert.strictEqual(parseTransactionOutputs(withInputs(1000)).inputCount, 1000);
    assertBothReject(withInputs(1001), /^Too many inputs$/, '1,001 inputs');

    const withOutputs = (count) => buildTx({ outputs: Array.from({ length: count }, () => [1n, TARGET]) });
    assert.strictEqual(parseTransactionOutputs(withOutputs(1000)).outputs.length, 1000);
    assert.strictEqual(payoutShare(withOutputs(1000), TARGET).paid, 1000n);
    assertBothReject(withOutputs(1001), /^Too many outputs$/, '1,001 outputs');

    const longest = Buffer.alloc(10000, 0x51);
    const tooLong = Buffer.alloc(10001, 0x51);
    assert.strictEqual(parseTransactionOutputs(buildTx({ inputs: [{ script: longest }], outputs })).isCoinbase, true);
    assertBothReject(buildTx({ inputs: [{ script: tooLong }], outputs }), /^Script too long$/, 'input script of 10,001 bytes');
    assertBothReject(buildTx({ outputs: [[1n, tooLong]] }), /^Script too long$/, 'output script of 10,001 bytes');

    // Exactly 1,000,000 bytes of valid transaction parse; one byte more does not.
    const sized = (lastLength) => buildTx({
        outputs: [...Array.from({ length: 99 }, () => [1n, longest]), [1n, Buffer.alloc(lastLength, 0x51)]],
    });
    const lastLength = 300 + 1000000 - sized(300).length;
    assert.strictEqual(sized(lastLength).length, 1000000, 'premise: a transaction of exactly 1,000,000 bytes');
    assert.strictEqual(parseTransactionOutputs(sized(lastLength)).outputs.length, 100);
    assert.strictEqual(sized(lastLength + 1).length, 1000001);
    assertBothReject(sized(lastLength + 1), /^Transaction too large$/, '1,000,001 bytes');
    assertBothReject(Buffer.alloc(5000000), /^Transaction too large$/, '5 MB of zeros');
}

function testForgedCounts() {
    // A count or a length is only a claim made by the sender: it has to be
    // refused before anything is allocated or looped over on its word.
    const outputs = [[1n, TARGET]];
    // 1,001 / 2^32 - 1 / 2^32 / 2^64 - 1
    for (const hex of ['fde903', 'feffffffff', 'ff0000000001000000', 'ffffffffffffffffff']) {
        const count = Buffer.from(hex, 'hex');
        assertBothReject(buildTx({ inputCount: count, outputs }), /^Too many inputs$/, `input count ${hex}`);
        assertBothReject(buildTx({ outputCount: count, outputs }), /^Too many outputs$/, `output count ${hex}`);
    }
    // 10,001 / 2^32 - 1 / 2^32 / 2^64 - 1
    for (const hex of ['fd1127', 'feffffffff', 'ff0000000001000000', 'ffffffffffffffffff']) {
        const length = Buffer.from(hex, 'hex');
        const input = Buffer.concat([NULL_TXID, uint32(NULL_INDEX), length, uint32(0xffffffff)]);
        const output = Buffer.concat([uint64(1n), length, TARGET]);
        assertBothReject(buildTx({ inputs: [input], outputs }), /^Script too long$/, `input script length ${hex}`);
        assertBothReject(buildTx({ outputs: [output] }), /^Script too long$/, `output script length ${hex}`);
    }
    // A count that disagrees with what is actually there.
    const truncated = /^Truncated transaction$/;
    assertBothReject(buildTx({ outputCount: varint(2), outputs }), truncated, 'two outputs claimed, one present');
    assertBothReject(buildTx({ inputCount: varint(2), outputs }), truncated, 'two inputs claimed, one present');
    assertBothReject(buildTx({ outputCount: varint(1), outputs: [[1n, TARGET], [1n, TARGET]] }),
        /^Trailing bytes after locktime$/, 'one output claimed, two present');
}

function testNonCanonicalVarints() {
    // Bitcoin refuses a CompactSize that is not in its shortest form, so a
    // transaction spelling 1 as fd 01 00 can never be part of a valid block.
    const outputs = [[1n, TARGET]];
    for (const hex of ['fd0100', 'fdfc00', 'fe01000000', 'feffff0000', 'ff0100000000000000', 'ffffffffff00000000']) {
        const padded = Buffer.from(hex, 'hex');
        const input = Buffer.concat([NULL_TXID, uint32(NULL_INDEX), padded, Buffer.from([0x51]), uint32(0xffffffff)]);
        const output = Buffer.concat([uint64(1n), padded, Buffer.from([0x51])]);
        assertBothReject(buildTx({ inputCount: padded, outputs }), /^Non-canonical varint$/, `input count ${hex}`);
        assertBothReject(buildTx({ outputCount: padded, outputs }), /^Non-canonical varint$/, `output count ${hex}`);
        assertBothReject(buildTx({ inputs: [input], outputs }), /^Non-canonical varint$/, `input script length ${hex}`);
        assertBothReject(buildTx({ outputs: [output] }), /^Non-canonical varint$/, `output script length ${hex}`);
    }
}

function testArguments() {
    const tx = buildTx({ outputs: [[1n, TARGET]] });
    const notBuffers = [
        undefined, null, 0, 1, 'abc', tx.toString('hex'), [], [...tx], {}, new Uint8Array(tx), tx.buffer, () => tx,
    ];
    notBuffers.forEach((value, i) => {
        assertRejects(() => parseTransactionOutputs(value), /^Transaction must be a Buffer$/, `transaction #${i}`);
        assertRejects(() => payoutShare(value, TARGET), /^Transaction must be a Buffer$/, `transaction #${i}`);
    });
    const notScripts = [
        undefined, null, 0, '', TARGET.toString('hex'), [], [...TARGET], {}, new Uint8Array(TARGET), Buffer.alloc(0),
    ];
    notScripts.forEach((value, i) => {
        assertRejects(() => payoutShare(tx, value), /^Script must be a non-empty Buffer$/, `script #${i}`);
    });
    assertBothReject(Buffer.alloc(0), /^Truncated transaction$/, 'empty buffer');
}

function testCopiesAndPurity() {
    const tx = buildTx({ outputs: [[5n, TARGET], [7n, POOL_FEE]] });
    const snapshot = tx.toString('hex');
    const script = Buffer.from(TARGET);
    const first = parseTransactionOutputs(tx);
    payoutShare(tx, script);
    assert.strictEqual(tx.toString('hex'), snapshot, 'parsing must not modify the transaction');
    assert.strictEqual(script.toString('hex'), TARGET.toString('hex'), 'payoutShare must not modify the script');

    // The caller may scribble on a returned script, or reuse the transaction
    // buffer afterwards: neither may show through on the other side.
    const returned = first.outputs[0].script;
    assert.strictEqual(returned.buffer.byteLength, returned.length, 'a returned script must own exact-size memory');
    returned.fill(0xff);
    assert.strictEqual(tx.toString('hex'), snapshot, 'returned scripts must not be views into the transaction');
    const second = parseTransactionOutputs(tx);
    tx.fill(0);
    assert.deepStrictEqual(summarize(second.outputs), [[5n, TARGET.toString('hex')], [7n, POOL_FEE.toString('hex')]]);

    // A transaction that is itself a view into a larger buffer (what
    // subarray() yields) is read within its own bounds only.
    const inner = buildTx({ outputs: [[5n, TARGET]] });
    const outer = Buffer.concat([Buffer.from('ffff', 'hex'), inner, Buffer.from('00', 'hex')]);
    assert.deepStrictEqual(parseTransactionOutputs(outer.subarray(2, 2 + inner.length)), parseTransactionOutputs(inner));
}

function testWithAddressDecoder() {
    // End to end, the way the worker uses the two modules together:
    // address -> scriptPubKey -> share of the coinbase.
    const mine = addressToScript('bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0');
    const coinbase = buildTx({ outputs: [[306250000n, mine], [6250000n, POOL_FEE], [0n, COMMITMENT]] });
    assert.deepStrictEqual(payoutShare(coinbase, mine),
        { paid: 306250000n, total: 312500000n, ratio: 0.98, isCoinbase: true });
    assert.deepStrictEqual(payoutShare(coinbase, addressToScript(GENESIS_ADDRESS)),
        { paid: 0n, total: 312500000n, ratio: 0, isCoinbase: true });

    // The genesis reward went to the public KEY behind 1A1zP1... as a P2PK
    // script. The address stands for the P2PKH script of the same key, and
    // matching is by exact script, so the address does not count as paid.
    assert.strictEqual(payoutShare(GENESIS, addressToScript(GENESIS_ADDRESS)).paid, 0n);
}

module.exports = function run() {
    testGenesisCoinbase();
    testStratumCoinbase();
    testPayoutShare();
    testRatio();
    testAmountRange();
    testScriptLengths();
    testTruncation();
    testTrailingBytes();
    testInputs();
    testLimits();
    testForgedCounts();
    testNonCanonicalVarints();
    testArguments();
    testCopiesAndPurity();
    testWithAddressDecoder();

    process.stdout.write('  coinbase: genesis + Stratum known answers, payout share, truncation, limits and malformed data passed\n');
};
