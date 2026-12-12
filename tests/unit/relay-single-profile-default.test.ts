/**
 * @jest-environment node
 */

// Untargeted jobs for someone who is not Mike: with no configured default
// profile, a lone connected instance signed in as anyone outside the estate's
// built-in accounts takes the job. Estate accounts and an explicit
// YESHIE_DEFAULT_PROFILE keep the strict refusal.

let createInstanceRegistry: any;
const saved = process.env.YESHIE_DEFAULT_PROFILE;

beforeAll(async () => {
  ({ createInstanceRegistry } = await import('../../packages/relay/instances.js'));
});

beforeEach(() => { delete process.env.YESHIE_DEFAULT_PROFILE; });
afterAll(() => {
  if (saved === undefined) delete process.env.YESHIE_DEFAULT_PROFILE;
  else process.env.YESHIE_DEFAULT_PROFILE = saved;
});

let n = 0;
function connect(reg: any, email: string | null) {
  const socket = { id: `sock-${++n}` };
  reg.register(socket, { instanceId: `inst-${n}`, profile: { email } });
  return socket;
}

test('a lone stranger profile takes an untargeted job', () => {
  const reg = createInstanceRegistry();
  connect(reg, 'someone@example.com');
  const r = reg.resolve({});
  expect(r.ok).toBe(true);
  expect(r.via).toBe('only_connected_profile');
  expect(r.instance.profile.email).toBe('someone@example.com');
});

test('a lone instance with no reported email also takes it', () => {
  const reg = createInstanceRegistry();
  connect(reg, null);
  expect(reg.resolve({}).ok).toBe(true);
});

test('two stranger profiles are still refused', () => {
  const reg = createInstanceRegistry();
  connect(reg, 'a@example.com');
  connect(reg, 'b@example.com');
  const r = reg.resolve({});
  expect(r.ok).toBe(false);
  expect(r.code).toBe('default_profile_not_connected');
});

test('a lone estate account that is not the default is still refused', () => {
  const reg = createInstanceRegistry();
  connect(reg, 'claude@mike-wolf.com');
  const r = reg.resolve({});
  expect(r.ok).toBe(false);
  expect(r.code).toBe('default_profile_not_connected');
});

test('the built-in default profile still wins when connected', () => {
  const reg = createInstanceRegistry();
  connect(reg, 'mw@mike-wolf.com');
  expect(reg.resolve({}).via).toBe('default_profile');
});

test('a configured default keeps the strict rule for a lone other profile', () => {
  process.env.YESHIE_DEFAULT_PROFILE = 'me@example.com';
  const reg = createInstanceRegistry();
  connect(reg, 'someone@example.com');
  const r = reg.resolve({});
  expect(r.ok).toBe(false);
  expect(r.error).toContain('me@example.com');
});
