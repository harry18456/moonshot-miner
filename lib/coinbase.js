// Read the outputs of a serialized transaction, to answer one question before
// any hashing is spent on a job: does the coinbase the pool handed out really
// pay the user's own address?
//
// Stratum V1 is plaintext and the pool is not trusted, so every byte parsed
// here is attacker-controlled. Each read is bounds-checked, and each count and
// length is capped before anything is done on its word. Data that Bitcoin
// itself would not deserialize (padded varints, bytes after the locktime) is
// refused as well: it can never end up in a valid block, and reading strictly
// leaves no room for this parser and the network to disagree about what the
// outputs are.
//
// Classic (non-witness) serialization, which is what a txid is computed over
// and what Stratum sends in two halves:
//   version(4) | input count | inputs | output count | outputs | locktime(4)
//   input:  prev txid(32) | prev index(4) | script length | script | sequence(4)
//   output: value(8, little-endian) | script length | script
// Counts and lengths are CompactSize integers ("varints").
//
// Pure: Buffers in, plain objects out, arguments never modified.

// Sanity limits, far above anything a real coinbase needs (a few hundred
// bytes, one input, a handful of outputs) and low enough that hostile data
// cannot make the parser loop or allocate for long.
const MAX_TX_BYTES = 1000000;
const MAX_INPUTS = 1000;
const MAX_OUTPUTS = 1000;
const MAX_SCRIPT_BYTES = 10000;
// Amounts are signed 64-bit integers in Bitcoin: with the top bit set a value
// is negative there, and no valid transaction carries one.
const MAX_AMOUNT = (1n << 63n) - 1n;
// The ratio is computed in whole millionths with integer arithmetic. That
// keeps it exact at amounts where Number would round, and makes a decimal
// threshold such as 0.98 compare exactly as it is written.
const RATIO_SCALE = 1000000n;

const VERSION_BYTES = 4;
const LOCKTIME_BYTES = 4;
const TXID_BYTES = 32;
const PREVOUT_BYTES = 36;
const SEQUENCE_BYTES = 4;
const AMOUNT_BYTES = 8;
// The "null" outpoint that only a coinbase input refers to.
const NULL_TXID = Buffer.alloc(TXID_BYTES);
const NULL_PREV_INDEX = 0xffffffff;

// The three long CompactSize forms by prefix byte: payload width, and the
// smallest value that actually needs that width.
const VARINT_FORMS = {
    0xfd: { bytes: 2, min: 0xfd },
    0xfe: { bytes: 4, min: 0x10000 },
    0xff: { bytes: 8, min: 0x100000000 },
};

function requireBytes(tx, offset, length) {
    if (length > tx.length - offset) throw new Error('Truncated transaction');
}

// Read a CompactSize integer: its value and the offset just past it.
function readVarInt(tx, offset) {
    requireBytes(tx, offset, 1);
    const prefix = tx[offset];
    if (prefix < 0xfd) return { value: prefix, next: offset + 1 };
    const form = VARINT_FORMS[prefix];
    requireBytes(tx, offset + 1, form.bytes);
    // Number() rounds an 8-byte value above 2^53. That is harmless: such a
    // value stays far above every limit it is compared with afterwards.
    const value = form.bytes === 8
        ? Number(tx.readBigUInt64LE(offset + 1))
        : tx.readUIntLE(offset + 1, form.bytes);
    // Bitcoin refuses any CompactSize that is not in its shortest form, so a
    // transaction containing one can never be part of a valid block.
    if (value < form.min) throw new Error('Non-canonical varint');
    return { value, next: offset + 1 + form.bytes };
}

// Locate a length-prefixed script without copying it.
function readScriptBounds(tx, offset) {
    const length = readVarInt(tx, offset);
    if (length.value > MAX_SCRIPT_BYTES) throw new Error('Script too long');
    requireBytes(tx, length.next, length.value);
    return { start: length.next, end: length.next + length.value };
}

// Exact-size copy that owns its memory. Small Buffers normally come out of
// Node's shared 8 kB pool, and a structured clone of such a Buffer (which is
// what postMessage makes) copies the whole pool, unrelated bytes included.
function copyBytes(tx, start, end) {
    const copy = Buffer.alloc(end - start);
    tx.copy(copy, 0, start, end);
    return copy;
}

// Skip one input, noting only whether it spends the null outpoint.
function readInput(tx, offset) {
    requireBytes(tx, offset, PREVOUT_BYTES);
    const isNull = tx.readUInt32LE(offset + TXID_BYTES) === NULL_PREV_INDEX
        && tx.subarray(offset, offset + TXID_BYTES).equals(NULL_TXID);
    const script = readScriptBounds(tx, offset + PREVOUT_BYTES);
    requireBytes(tx, script.end, SEQUENCE_BYTES);
    return { isNull, next: script.end + SEQUENCE_BYTES };
}

function readInputs(tx, offset) {
    const count = readVarInt(tx, offset);
    // Zero inputs is never valid. It is also how the segwit serialization
    // shows up here: its marker byte 0x00 sits where the count belongs.
    if (count.value === 0) throw new Error('Transaction has no inputs');
    if (count.value > MAX_INPUTS) throw new Error('Too many inputs');
    let next = count.next;
    let nullInputs = 0;
    for (let i = 0; i < count.value; i++) {
        const input = readInput(tx, next);
        if (input.isNull) nullInputs++;
        next = input.next;
    }
    return { count: count.value, isCoinbase: count.value === 1 && nullInputs === 1, next };
}

function readOutput(tx, offset) {
    requireBytes(tx, offset, AMOUNT_BYTES);
    const value = tx.readBigUInt64LE(offset);
    if (value > MAX_AMOUNT) throw new Error('Output value out of range');
    const script = readScriptBounds(tx, offset + AMOUNT_BYTES);
    return { output: { value, script: copyBytes(tx, script.start, script.end) }, next: script.end };
}

function readOutputs(tx, offset) {
    const count = readVarInt(tx, offset);
    if (count.value > MAX_OUTPUTS) throw new Error('Too many outputs');
    const outputs = [];
    let next = count.next;
    for (let i = 0; i < count.value; i++) {
        const parsed = readOutput(tx, next);
        outputs.push(parsed.output);
        next = parsed.next;
    }
    return { outputs, next };
}

/**
 * Parse a serialized non-witness transaction far enough to list its outputs.
 * @param {Buffer} tx  serialized non-witness transaction
 * @returns {{ inputCount: number, isCoinbase: boolean, outputs: Array<{ value: bigint, script: Buffer }> }}
 *   isCoinbase: exactly one input whose prev txid is 32 zero bytes and prev index is 0xffffffff.
 *   Each script is a copy that shares no memory with `tx`.
 * @throws {Error} with a short message on any malformed, truncated or oversized data, and when bytes remain after locktime.
 */
function parseTransactionOutputs(tx) {
    if (!Buffer.isBuffer(tx)) throw new TypeError('Transaction must be a Buffer');
    if (tx.length > MAX_TX_BYTES) throw new Error('Transaction too large');
    requireBytes(tx, 0, VERSION_BYTES);
    const inputs = readInputs(tx, VERSION_BYTES);
    const outputs = readOutputs(tx, inputs.next);
    requireBytes(tx, outputs.next, LOCKTIME_BYTES);
    // Bytes after the locktime would be hashed into the txid without being
    // understood here, so they cannot be waved through.
    if (outputs.next + LOCKTIME_BYTES !== tx.length) throw new Error('Trailing bytes after locktime');
    return { inputCount: inputs.count, isCoinbase: inputs.isCoinbase, outputs: outputs.outputs };
}

/**
 * How much of a transaction's output value goes to one scriptPubKey.
 * @param {Buffer} tx  serialized non-witness transaction
 * @param {Buffer} script  scriptPubKey to look for
 * @returns {{ paid: bigint, total: bigint, ratio: number, isCoinbase: boolean }}
 *   paid = sum of values of outputs whose script equals `script` exactly; total = sum of all output values;
 *   ratio = paid/total as a Number in [0, 1], rounded down to six decimals, and 0 when total is 0n.
 * @throws {Error} same conditions as parseTransactionOutputs, or when `script` is not a non-empty Buffer.
 */
function payoutShare(tx, script) {
    if (!Buffer.isBuffer(script) || script.length === 0) throw new TypeError('Script must be a non-empty Buffer');
    const { outputs, isCoinbase } = parseTransactionOutputs(tx);
    const sum = (list) => list.reduce((acc, output) => acc + output.value, 0n);
    const total = sum(outputs);
    const paid = sum(outputs.filter((output) => output.script.equals(script)));
    const ratio = total === 0n ? 0 : Number(paid * RATIO_SCALE / total) / Number(RATIO_SCALE);
    return { paid, total, ratio, isCoinbase };
}

module.exports = { parseTransactionOutputs, payoutShare };
