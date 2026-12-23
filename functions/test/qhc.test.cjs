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

// Contact details: the phone numbers and emails regions and AOs list with F3 Nation.
function loadContacts() {
  const contacts = source.slice(source.indexOf('export function contactUrl'), source.indexOf('async function fetchActiveOrgs'));
  const context = vm.createContext({exports: {}});
  vm.runInContext(ts.transpile(contacts, {target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS}), context);
  return context;
}
test('a phone number is published the way it can be dialed, however it was typed', () => {
  const {contactPhone} = loadContacts();
  assert.equal(contactPhone('703.973.8942'), '703-973-8942');
  assert.equal(contactPhone('+1 (573) 702-9026'), '573-702-9026');
  assert.equal(contactPhone(' 5127639077 '), '512-763-9077');
  assert.equal(contactPhone('843/ 345 /883 seven'), '843-345-8837');
  assert.equal(contactPhone('916-846-4618 x12'), '916-846-4618');
  assert.equal(contactPhone('+44 20 7946 0958'), '+442079460958');
});
test('half a phone number, or something that is not one, is left out', () => {
  const {contactPhone} = loadContacts();
  for (const value of [null, '', '  ', '555-1234', '843 345 883', 'ask the Q', '123-456-7890']) {
    assert.equal(contactPhone(value), undefined, String(value));
  }
});
test('an email is published when it is one address and nothing more', () => {
  const {contactEmail} = loadContacts();
  assert.equal(contactEmail(' Info@F3Boston.com '), 'Info@F3Boston.com');
  assert.equal(contactEmail('mailto:f3.the-dump+q@mail.example.org'), 'f3.the-dump+q@mail.example.org');
  for (const value of [null, '', 'ask the Q', 'info@f3boston', 'a@b.com, c@d.com', 'a@b.com?cc=c@d.com', 'Info <a@b.com>']) {
    assert.equal(contactEmail(value), undefined, String(value));
  }
});
test('regions and AOs each carry their own phone and email', () => {
  const {buildRegionContacts, buildAoContacts} = loadContacts();
  const org = {logoUrl: null, website: null, twitter: null, facebook: null, instagram: null, isActive: true};
  const orgs = [
    {...org, id: 1, name: 'Boston', orgType: 'region', phone: '6176973823', email: 'info@f3boston.com'},
    {...org, id: 2, name: 'Quiet', orgType: 'region', phone: null, email: null},
    {...org, id: 3, name: 'The Dump', orgType: 'ao', phone: '6175909193'},
    {...org, id: 4, name: 'Closed', orgType: 'ao', phone: '6175909193', email: 'closed@f3boston.com', isActive: false},
    {...org, id: 5, name: 'Neither', orgType: 'ao', phone: '', email: ''},
    {...org, id: 6, name: 'The Yard', orgType: 'ao', email: 'yard@f3boston.com'},
  ];
  assert.deepEqual(
      JSON.parse(JSON.stringify(buildRegionContacts(orgs))),
      {Boston: {email: 'info@f3boston.com', phone: '617-697-3823'}});
  assert.deepEqual(
      JSON.parse(JSON.stringify(buildAoContacts(orgs))),
      {3: {phone: '617-590-9193'}, 6: {email: 'yard@f3boston.com'}});
});
