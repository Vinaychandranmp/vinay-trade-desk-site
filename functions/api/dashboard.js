const APPS_SCRIPT_API_URL = 'https://script.google.com/macros/s/AKfycbwG9TAEJQylzyJY6Osw_lUBWrkXX053zWoQF4CelS3OMfr9V3jCF4VRji8POxkl37TB/exec';

export async function onRequestGet(context) {
  const requestUrl = new URL(context.request.url);
  const upstreamUrl = new URL(APPS_SCRIPT_API_URL);
  upstreamUrl.searchParams.set('page', 'api');
  if (requestUrl.searchParams.get('refresh') === '1') {
    upstreamUrl.searchParams.set('refresh', '1');
  }

  try {
    const upstream = await fetch(upstreamUrl.toString(), {
      headers: { Accept: 'application/json' },
      redirect: 'follow'
    });
    const body = await upstream.text();
    let payload;
    try {
      payload = JSON.parse(body);
    } catch (error) {
      const type = upstream.headers.get('content-type') || 'an unknown content type';
      return jsonResponse({ ok: false, error: 'The Apps Script dashboard returned ' + type + ' instead of scan data.' }, 502);
    }
    if (!upstream.ok) {
      return jsonResponse({ ok: false, error: payload.error || 'The Apps Script dashboard is unavailable.' }, 502);
    }
    return jsonResponse(payload, 200);
  } catch (error) {
    return jsonResponse({ ok: false, error: 'Unable to reach the Apps Script dashboard.' }, 502);
  }
}

function jsonResponse(payload, status) {
  return new Response(JSON.stringify(payload), {
    status: status,
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}
