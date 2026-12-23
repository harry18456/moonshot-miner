// Minimal dependency-free test runner. Every test/*.test.js file exports one
// function (sync or async) that throws or rejects on failure.
//
//   npm test                      run every group
//   node test/run.js stratum ui   run only the groups whose name contains a word
const fs = require('fs');
const path = require('path');

const SUFFIX = '.test.js';

function discover(filters) {
    return fs.readdirSync(__dirname)
        .filter((file) => file.endsWith(SUFFIX))
        .map((file) => file.slice(0, -SUFFIX.length))
        .filter((name) => filters.length === 0 || filters.some((filter) => name.includes(filter)))
        .sort();
}

async function runGroup(name) {
    const startedAt = Date.now();
    try {
        // Loading is inside the try: a syntax error in one file is that
        // group's failure, not the end of the whole run.
        await require(path.join(__dirname, name + SUFFIX))();
        process.stdout.write(`PASS ${name} (${Date.now() - startedAt} ms)\n`);
        return true;
    } catch (err) {
        process.stderr.write(`FAIL ${name}: ${err && err.message}\n${err && err.stack}\n`);
        return false;
    }
}

(async () => {
    const names = discover(process.argv.slice(2));
    if (names.length === 0) {
        process.stderr.write('No test group matches\n');
        process.exit(1);
    }
    let failed = 0;
    for (const name of names) {
        if (!(await runGroup(name))) failed++;
    }
    if (failed) {
        process.stderr.write(`\n${failed} of ${names.length} test group(s) failed\n`);
        process.exit(1);
    }
    process.stdout.write(`\nAll ${names.length} test groups passed\n`);
})();
