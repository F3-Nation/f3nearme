const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

// Exercise the actual sweep without initializing Firebase or making network calls.
const source = fs.readFileSync('src/index.ts', 'utf8');
const sweep = source.slice(source.indexOf('interface CalendarScheduleEvent'), source.indexOf('async function getQHcEnrichment'));
function load(events, attendance) {
  const calls = [];
  const context = vm.createContext({
    URL, console: {log() {}, warn() {}}, API_BASE_URL: 'https://api.example.test', DATA_PREFIX: 'data',
    delay: async () => {},
    fetchWithRetry: async url => {
      calls.push(url);
      if (url.endsWith('/regions')) return {regions: [{id: 123}]};
      if (url.includes('calendar-home-schedule')) {
        assert.equal(new URL(url).searchParams.has('userId'), false, 'anonymous schedule must omit userId');
        return {events};
      }
      return {attendance};
    },
  });
  vm.runInContext(ts.transpile(sweep, {target: ts.ScriptTarget.ES2020}), context);
  return {run: () => context.buildQHcEnrichment(), calls};
}
const date = new Date().toISOString().slice(0, 10);
const event = {id: 42, seriesId: 7, startDate: date, startTime: '0600', plannedQs: 'Leader, CoLeader'};
test('anonymous schedule preserves Q/co-Q and counts unique planned people including leaders', async () => {
  const {run} = load([event], [
    {userId: 1, isPlanned: true, attendanceType: 'q'},
    {userId: 2, isPlanned: true, attendanceType: 'co_q'},
    {userId: 3, isPlanned: true, attendanceType: 'pax'},
    {userId: 3, isPlanned: true, attendanceType: 'pax'},
    {userId: 4, isPlanned: false, attendanceType: 'pax'},
  ]);
  const result = await run();
  assert.equal(result.series[7].nextQ, 'Leader, CoLeader');
  assert.equal(result.series[7].hcCount, 3);
});
test('no sign-ups produces no Q or HC badges', async () => {
  const {run} = load([{...event, plannedQs: null}], []);
  assert.equal(Object.keys((await run()).series).length, 0);
});
test('Q-only schedule with empty attendance does not invent an HC count', async () => {
  const {run} = load([event], []);
  const result = await run();
  assert.equal(result.series[7].nextQ, event.plannedQs);
  assert.equal(result.series[7].hcCount, undefined);
});
