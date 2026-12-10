import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executeTool,
  validateProviderSecrets,
  providers,
  tools,
} from '../src/tools.js';
const resolver = (values) => ({
  get: async (provider) =>
    values[provider] ? { secrets: values[provider] } : null,
  missing: { status: 503, error: 'provider_not_configured' },
});
const none = resolver({});
const kakaoCredentials = resolver({ kakao_search: { restApiKey: 'secret' } });
test('rejects invalid inputs and missing credentials', async () => {
  assert.equal(
    (await executeTool('kakao_search.search_places', {}, none)).status,
    400,
  );
  assert.equal(
    (await executeTool('kakao_search.search_places', { query: '서울' }, none))
      .status,
    503,
  );
});
test('provider errors do not expose response bodies', async () => {
  const result = await executeTool(
    'kakao_search.search_places',
    { query: '서울' },
    kakaoCredentials,
    async () => new Response('sensitive', { status: 401 }),
  );
  assert.deepEqual(result, {
    status: 502,
    error: 'provider_error',
    providerAttempts: 1,
  });
});
test("missing credentials return the resolver's missing response", async () => {
  const forbidden = {
    get: async () => null,
    missing: { status: 403, error: 'provider_not_connected' },
  };
  assert.deepEqual(
    await executeTool('kakao_search.search_places', { query: 'x' }, forbidden),
    { status: 403, error: 'provider_not_connected', providerAttempts: 0 },
  );
});
test('undecryptable credentials return credential_unavailable', async () => {
  const broken = {
    get: async () => {
      throw Object.assign(new Error('x'), {
        name: 'CredentialUnavailableError',
      });
    },
    missing: {},
  };
  assert.deepEqual(
    await executeTool('kakao_search.search_places', { query: 'x' }, broken),
    { status: 500, error: 'credential_unavailable', providerAttempts: 0 },
  );
});
test('other resolver failures propagate', async () => {
  const failing = {
    get: async () => {
      throw new Error('db down');
    },
    missing: {},
  };
  await assert.rejects(
    () => executeTool('kakao_search.search_places', { query: 'x' }, failing),
    /db down/,
  );
});
test('invalid input is rejected before credentials are read', async () => {
  let reads = 0;
  const counting = {
    get: async () => {
      reads++;
      return null;
    },
    missing: {},
  };
  assert.equal(
    (await executeTool('kakao_search.search_places', {}, counting)).status,
    400,
  );
  assert.equal(
    (await executeTool('nope', { query: 'x' }, counting)).status,
    404,
  );
  assert.equal(reads, 0);
});
test('providers lists required fields', () => {
  assert.deepEqual(providers.kakao_search.fields, ['restApiKey']);
  assert.deepEqual(providers.dart.fields, ['apiKey']);
});
test('validateProviderSecrets trims, and rejects unknown, missing and invalid fields', () => {
  assert.deepEqual(
    validateProviderSecrets('kakao_search', { restApiKey: '  k  ' }),
    { restApiKey: 'k' },
  );
  assert.throws(
    () =>
      validateProviderSecrets('kakao_search', { restApiKey: 'k', extra: 'x' }),
    /extra/,
  );
  assert.throws(
    () => validateProviderSecrets('kakao_search', {}),
    /restApiKey/,
  );
  assert.throws(
    () => validateProviderSecrets('kakao_search', { restApiKey: 1 }),
    /restApiKey/,
  );
  assert.throws(
    () => validateProviderSecrets('kakao_search', { restApiKey: '  ' }),
    /restApiKey/,
  );
  assert.throws(() => validateProviderSecrets('kakao_search', null), TypeError);
  assert.throws(
    () => validateProviderSecrets('Naver', {}),
    /kakao_search, dart/,
  );
});
test('validation errors never echo secret values', () => {
  for (const input of [
    { restApiKey: 'S3CRET', extra: 'S3CRET' },
    { restApiKey: 5, other: 'S3CRET' },
  ]) {
    try {
      validateProviderSecrets('kakao_search', input);
      assert.fail('should throw');
    } catch (error) {
      assert.ok(!error.message.includes('S3CRET'));
    }
  }
});
test('providerAttempts is 0 unless a provider call was made', async () => {
  assert.equal(
    (await executeTool('nope', { query: 'x' }, none)).providerAttempts,
    0,
  );
  assert.equal(
    (await executeTool('kakao_search.search_places', {}, none))
      .providerAttempts,
    0,
  );
  assert.equal(
    (await executeTool('kakao_search.search_places', { query: 'x' }, none))
      .providerAttempts,
    0,
  );
  assert.equal(
    (
      await executeTool(
        'kakao_search.search_places',
        { query: 'x' },
        kakaoCredentials,
        async () => Response.json({}),
      )
    ).providerAttempts,
    1,
  );
  assert.equal(
    (
      await executeTool(
        'kakao_search.search_places',
        { query: 'x' },
        kakaoCredentials,
        async () => new Response('', { status: 500 }),
      )
    ).providerAttempts,
    1,
  );
  assert.equal(
    (
      await executeTool(
        'kakao_search.search_places',
        { query: 'x' },
        kakaoCredentials,
        async () => {
          throw new Error('down');
        },
      )
    ).providerAttempts,
    1,
  );
});

test('every catalog tool has an English title and summary', async () => {
  const { tools } = await import('../src/tools.js');
  for (const tool of tools) {
    assert.ok(tool.title && tool.summary, tool.id);
    assert.match(tool.summary, /^[A-Z].*\.$/);
  }
  assert.deepEqual(
    tools.map((tool) => tool.title),
    [
      'Kakao place search',
      'Kakao address search',
      'OpenDART disclosure search',
      'OpenDART company overview',
      'OpenDART key financial accounts',
      'OpenDART full financial statements',
      'OpenDART financial ratios',
      'OpenDART dividends',
      'OpenDART executives',
      'OpenDART employees',
      'OpenDART largest shareholders',
      'OpenDART capital changes',
      'OpenDART treasury stock',
      'OpenDART large holdings',
      'OpenDART insider holdings',
      'Gmail message search',
      'Gmail message',
      'Gmail send email',
      'Gmail forward message',
      'Gmail create draft',
      'Gmail send draft',
      'Gmail delete draft',
      'Gmail change labels',
      'Gmail trash message',
      'Gmail labels',
      'YouTube video search',
      'YouTube video details',
      'My YouTube uploads',
      'YouTube channel',
      'YouTube channel uploads',
      'YouTube playlists',
      'YouTube playlist videos',
      'YouTube subscriptions',
      'YouTube video categories',
      'YouTube create playlist',
      'YouTube update playlist',
      'YouTube delete playlist',
      'YouTube add video to playlist',
      'YouTube remove playlist item',
      'YouTube update video',
      'YouTube delete video',
      'YouTube rate video',
      'YouTube comments',
      'YouTube post comment',
      'YouTube reply to comment',
      'YouTube delete comment',
      'YouTube moderate comment',
      'Instagram profile',
      'Instagram posts',
      'Instagram post',
      'Instagram carousel items',
      'Instagram comments',
      'Instagram comment replies',
      'Instagram post insights',
      'Instagram account insights',
      'Instagram publishing limit',
      'Instagram create post',
      'Instagram reply to comment',
      'Instagram hide comment',
      'Instagram delete comment',
      'Kakao profile',
      'KakaoTalk calendars',
      'KakaoTalk calendar events',
      'KakaoTalk message to me',
      'KakaoTalk friends',
      'KakaoTalk message to friends',
      'KakaoTalk calendar event (create)',
      'KakaoTalk calendar event (update)',
      'KakaoTalk calendar event (delete)',
      'Naver profile',
      'Naver calendar event (create)',
    ],
  );
});

test('executeTool never runs a connection-backed tool as a credential tool', async () => {
  const { executeTool } = await import('../src/tools.js');
  const result = await executeTool(
    'gmail.search_messages',
    { query: 'x' },
    { get: async () => ({ restApiKey: 'r' }), missing: {} },
    async () => {
      throw new Error('must not call the provider');
    },
  );
  assert.deepEqual([result.status, result.error], [409, 'connection_required']);
});

test('the catalog lists the Gmail tools with an optional connection input', async () => {
  const { tools } = await import('../src/tools.js');
  for (const id of ['gmail.search_messages', 'gmail.get_message']) {
    const tool = tools.find((entry) => entry.id === id);
    assert.deepEqual(tool.connection, {
      provider: 'google',
      scope: 'https://www.googleapis.com/auth/gmail.readonly',
    });
    assert.deepEqual(tool.inputSchema.properties.connection, {
      type: 'string',
      minLength: 1,
      maxLength: 100,
    });
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(!tool.inputSchema.required?.includes('connection'));
  }
});

test("dart tools run with the workspace's OpenDART key", async () => {
  let seen;
  const result = await executeTool(
    'dart.get_company',
    { corp_code: '00126380' },
    resolver({ dart: { apiKey: 'K' } }),
    async (url) => {
      seen = new URL(url);
      return Response.json({ status: '000', corp_name: 'x' });
    },
  );
  assert.equal(result.status, 200);
  assert.equal(seen.searchParams.get('crtfc_key'), 'K');
  assert.equal(seen.pathname, '/api/company.json');
});

test('every dart tool accepts input built from its own schema and reaches OpenDART', async () => {
  const { tools } = await import('../src/tools.js');
  const example = { corp_code: '00126380', year: 2024 };
  for (const tool of tools.filter(
    (entry) =>
      entry.provider === 'dart' && entry.id !== 'dart.list_disclosures',
  )) {
    const { properties, required } = tool.inputSchema;
    const input = Object.fromEntries(
      required.map((key) => [key, example[key] ?? properties[key].enum[0]]),
    );
    // Optional choices at their last allowed value, so a non-default one is checked too.
    for (const [key, schema] of Object.entries(properties))
      if (!required.includes(key) && schema.enum)
        input[key] = schema.enum.at(-1);
    let reached = false;
    const result = await executeTool(
      tool.id,
      input,
      resolver({ dart: { apiKey: 'K' } }),
      async () => {
        reached = true;
        return Response.json({ status: '000', list: [] });
      },
    );
    assert.equal(result.status, 200, `${tool.id} ${JSON.stringify(input)}`);
    assert.ok(reached, tool.id);
  }
});

test('dart input is validated before credentials are read', async () => {
  let reads = 0;
  const counting = {
    get: async () => {
      reads += 1;
      return { secrets: { apiKey: 'K' } };
    },
    missing: { status: 503, error: 'provider_not_configured' },
  };
  assert.deepEqual(await executeTool('dart.get_company', {}, counting), {
    status: 400,
    error: 'invalid_input',
    providerAttempts: 0,
  });
  assert.equal(
    (
      await executeTool(
        'dart.list_disclosures',
        { start_date: '2026-02-30' },
        counting,
      )
    ).status,
    400,
  );
  assert.equal(reads, 0);
});

test("dart without credentials returns the resolver's missing response", async () => {
  assert.deepEqual(
    await executeTool('dart.get_company', { corp_code: '00126380' }, none),
    { status: 503, error: 'provider_not_configured', providerAttempts: 0 },
  );
});

test('a key tool takes an optional connection, passes it to the resolver and never to the provider', async () => {
  const asked = [];
  const named = {
    get: async (provider, name) => {
      asked.push([provider, name]);
      return name === 'Team B'
        ? { secrets: { restApiKey: 'b' } }
        : { error: 'connection_not_found' };
    },
    missing: {},
  };
  const result = await executeTool(
    'kakao_search.search_places',
    { query: '서울', connection: ' Team B ' },
    named,
    async (url, options) => {
      assert.equal(url.searchParams.get('connection'), null);
      assert.equal(options.headers.Authorization, 'KakaoAK b');
      return Response.json({ documents: [] });
    },
  );
  assert.equal(result.status, 200);
  assert.deepEqual(
    await executeTool(
      'kakao_search.search_places',
      { query: '서울', connection: 'Nope' },
      named,
    ),
    { status: 404, error: 'connection_not_found', providerAttempts: 0 },
  );
  let sent;
  assert.equal(
    (
      await executeTool(
        'dart.get_company',
        { corp_code: '00126380', connection: 'Team B' },
        { get: async () => ({ secrets: { apiKey: 'K' } }), missing: {} },
        async (url) => {
          sent = url;
          return Response.json({ status: '000' });
        },
      )
    ).status,
    200,
  );
  assert.equal(String(sent).includes('connection'), false);
  assert.deepEqual(asked, [
    ['kakao_search', 'Team B'],
    ['kakao_search', 'Nope'],
  ]);
});

test('several key connections and no name is 409 connection_required with their labels', async () => {
  const many = {
    get: async () => ({
      error: 'connection_required',
      connections: ['A', 'B'],
    }),
    missing: {},
  };
  assert.deepEqual(
    await executeTool('kakao_search.search_places', { query: 'x' }, many),
    {
      status: 409,
      error: 'connection_required',
      connections: ['A', 'B'],
      providerAttempts: 0,
    },
  );
});

test('a bad connection input is invalid_input before credentials are read', async () => {
  let reads = 0;
  const counting = {
    get: async () => {
      reads += 1;
      return { secrets: { restApiKey: 'r' } };
    },
    missing: {},
  };
  for (const connection of ['', '  ', 5, null, 'x'.repeat(101)]) {
    assert.deepEqual(
      await executeTool(
        'kakao_search.search_places',
        { query: 'x', connection },
        counting,
      ),
      { status: 400, error: 'invalid_input', providerAttempts: 0 },
      String(connection),
    );
  }
  assert.equal(reads, 0);
});

test('every built-in tool declares a loose object output schema', async () => {
  const { tools } = await import('../src/tools.js');
  for (const tool of tools) {
    assert.equal(tool.outputSchema?.type, 'object', tool.id);
    assert.ok(Object.keys(tool.outputSchema.properties).length > 0, tool.id);
    assert.equal(tool.outputSchema.required, undefined, tool.id);
    assert.notEqual(tool.outputSchema.additionalProperties, false, tool.id);
  }
  assert.deepEqual(
    Object.keys(
      tools.find((tool) => tool.id === 'kakao_search.search_places')
        .outputSchema.properties,
    ),
    ['meta', 'documents'],
  );
});

test('every built-in tool is marked read or write', () => {
  assert.ok(tools.length > 0);
  assert.ok(
    tools.every(
      (tool) =>
        Object.hasOwn(tool, 'access') &&
        ['read', 'write'].includes(tool.access),
    ),
  );
});
test('catalog writes declare an approval default, and required ones are approvable', async () => {
  const { approvable } = await import('../src/approvals.js');
  for (const tool of tools.filter((item) => item.access === 'write')) {
    assert.ok(['required', 'none'].includes(tool.approval), tool.id);
    if (tool.approval === 'required') assert.ok(approvable(tool), tool.id);
  }
});
