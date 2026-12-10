// Hash routes: #/ , #/account (members) , #/settings , #/workspaces , #/workspaces/<id>?tab=integrations|keys|webhook|triggers|members|activity , #/invite/<token> (members) , #/integrations , #/integrations/<id> , #/executions , #/audit.
// The agents tab (#/workspaces/<id>?tab=agents) exists in member mode only. #/workspaces/<id>/integrations/<provider> is one integration in one workspace (both modes).
// Filters live in the hash query so links can be shared and Back works.
export const TABS = [
  'overview',
  'integrations',
  'keys',
  'webhook',
  'triggers',
  'members',
  'activity',
  'approvals',
  'agents',
];
const NOT_FOUND = { name: 'notfound', params: {}, query: {} };

const decode = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
};

export function parseHash(hash = '') {
  const [path, ...rest] = String(hash).replace(/^#/, '').split('?');
  const query = Object.fromEntries(new URLSearchParams(rest.join('?')));
  const segments = path.split('/');
  if (segments[0] === '') segments.shift();
  while (segments.at(-1) === '') segments.pop();

  const [first, second, ...extra] = segments;
  if (
    first === 'workspaces' &&
    extra.length === 2 &&
    extra[0] === 'integrations'
  ) {
    const id = decode(second);
    const provider = decode(extra[1]);
    return id && provider && !id.includes('/') && !provider.includes('/')
      ? { name: 'workspace-integration', params: { id, provider }, query }
      : NOT_FOUND;
  }
  if (extra.length) return NOT_FOUND;
  if (first === undefined)
    return second === undefined
      ? { name: 'overview', params: {}, query }
      : NOT_FOUND;
  if (second === undefined) {
    if (first === 'workspaces')
      return { name: 'workspaces', params: {}, query };
    if (first === 'account') return { name: 'account', params: {}, query };
    if (first === 'settings') return { name: 'settings', params: {}, query };
    if (first === 'integrations')
      return { name: 'integrations', params: {}, query };
    // The page was called Providers before integration access existed; old links land on Integrations.
    if (first === 'providers')
      return { name: 'integrations', params: {}, query, moved: true };
    if (first === 'executions')
      return { name: 'executions', params: {}, query };
    if (first === 'audit') return { name: 'audit', params: {}, query };
    return NOT_FOUND;
  }
  const id = decode(second);
  if (!id || id.includes('/')) return NOT_FOUND;
  if (first === 'integrations')
    return { name: 'integration', params: { id }, query };
  if (first === 'invite')
    return { name: 'invite', params: { token: id }, query };
  if (first === 'workspaces') {
    return {
      name: 'workspace',
      params: { id },
      query: {
        ...query,
        tab: TABS.includes(query.tab) ? query.tab : 'overview',
      },
    };
  }
  return NOT_FOUND;
}

export function buildHash(name, params = {}, query = {}) {
  const base =
    {
      overview: '#/',
      account: '#/account',
      settings: '#/settings',
      workspaces: '#/workspaces',
      integrations: '#/integrations',
      executions: '#/executions',
      audit: '#/audit',
    }[name] ??
    (name === 'workspace'
      ? `#/workspaces/${encodeURIComponent(params.id)}`
      : name === 'workspace-integration'
        ? `#/workspaces/${encodeURIComponent(params.id)}/integrations/${encodeURIComponent(params.provider)}`
        : name === 'integration'
          ? `#/integrations/${encodeURIComponent(params.id)}`
          : '#/');
  const search = new URLSearchParams(
    Object.entries(query).filter(
      ([, value]) => value !== undefined && value !== null && value !== '',
    ),
  ).toString();
  return search ? `${base}?${search}` : base;
}

// A plugin's screen, #/<route>[/<segment>...], when `views` has that route; null otherwise or when a segment is broken.
export function extensionRoute(hash, views) {
  const [path, ...rest] = String(hash).replace(/^#\/?/, '').split('?');
  const [name, ...segments] = path.split('/').filter(Boolean).map(decode);
  if (
    !name ||
    !Object.hasOwn(views, name) ||
    segments.some((segment) => segment === null || segment.includes('/'))
  )
    return null;
  return {
    name,
    params: { segments },
    query: Object.fromEntries(new URLSearchParams(rest.join('?'))),
    extension: true,
  };
}
