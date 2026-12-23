// The rule by which both end-to-end runs judge the app's log
// (test/e2e/app-log.js). A rule that lets a failure pass would make those runs
// say "passed" about an app that is not healthy.
const assert = require('assert');
const { BAD_EVENTS, LATE_PAGE, failures } = require('./e2e/app-log');

const log = (...events) => events.map((event) => ({ event }));

module.exports = function run() {
    assert.deepStrictEqual(failures(log('app_start', 'window_ready', 'miner_start', 'share_accepted', 'app_quit')), []);
    assert.deepStrictEqual(failures([]), []);
    for (const event of BAD_EVENTS) {
        assert.deepStrictEqual(failures(log('app_start', event, 'window_ready')), [{ event }], event);
        assert.deepStrictEqual(failures(log(event), { starting: true }), [{ event }], `${event}, while the app comes up`);
    }
    for (const event of ['uncaught_exception', 'window_load_failed', 'renderer_gone', 'ipc_rejected', 'worker_exit']) {
        assert.ok(BAD_EVENTS.includes(event), event);
    }
    assert.strictEqual(LATE_PAGE, 'window_not_ready');
    assert.ok(!BAD_EVENTS.includes(LATE_PAGE), 'a late page has a rule of its own');

    // The page took longer than the app waits for it, and then it came: a slow
    // computer, not a failure.
    assert.deepStrictEqual(failures(log('app_start', LATE_PAGE, 'window_ready', 'app_quit')), []);
    // A page that never came is one. So is the page of a later window.
    assert.deepStrictEqual(failures(log('app_start', LATE_PAGE, 'app_quit')), [{ event: LATE_PAGE }]);
    assert.deepStrictEqual(failures(log('window_ready', LATE_PAGE)), [{ event: LATE_PAGE }]);
    assert.deepStrictEqual(failures(log(LATE_PAGE, 'window_ready', LATE_PAGE)), [{ event: LATE_PAGE }]);
    // While the app is still coming up, a late page may yet come.
    assert.deepStrictEqual(failures(log('app_start', LATE_PAGE), { starting: true }), []);
    assert.deepStrictEqual(failures(log(LATE_PAGE, 'renderer_gone'), { starting: true }), [{ event: 'renderer_gone' }]);

    process.stdout.write('  e2e-log: failures are told from a page that was only late\n');
};
