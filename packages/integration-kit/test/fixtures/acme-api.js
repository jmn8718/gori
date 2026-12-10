export async function getThing(id, apiKey, fetch) {
  let response;
  try {
    response = await fetch(
      `https://api.acme.test/things/${encodeURIComponent(id)}`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
    );
  } catch {
    return { status: 502, error: 'provider_unavailable', providerAttempts: 1 };
  }
  if (response.status === 404)
    return { status: 404, error: 'not_found', providerAttempts: 1 };
  if (!response.ok)
    return { status: 502, error: 'provider_error', providerAttempts: 1 };
  const { id: thingId, name } = await response.json();
  return { status: 200, data: { id: thingId, name }, providerAttempts: 1 };
}
