// The runner of the test files that are a list of cases.

/**
 * Runs every case, also after a failure, so that one defect in the module does
 * not hide the next one. Every case builds fakes of its own.
 * @param {string} label  name of the test group, for the summary line
 * @param {Function[]} cases
 * @param {string} summary  what the cases cover
 * @throws {Error} that names every case that failed (`failedCases`)
 */
function runCases(label, cases, summary) {
    const failed = cases.flatMap((testCase) => {
        try {
            testCase();
            return [];
        } catch (err) {
            return [{ name: testCase.name, err }];
        }
    });
    if (failed.length > 0) {
        const names = failed.map(({ name }) => name);
        const error = new Error(`${failed.length} of ${cases.length} cases failed: ${names.join(', ')}`);
        error.failedCases = names;
        error.stack = failed.map(({ name, err }) => `--- ${name}\n${err && err.stack}`).join('\n');
        throw error;
    }
    process.stdout.write(`  ${label}: ${cases.length} cases passed (${summary})\n`);
}

module.exports = { runCases };
