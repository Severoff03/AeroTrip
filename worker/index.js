/**
 * AeroTrip Live Flight Data Proxy (Cloudflare Worker)
 *
 * Supported official upstream sources:
 *  1. Travelpayouts / Aviasales Data API v3 (env.TRAVELPAYOUTS_TOKEN)
 *     - Real cached RUB/EUR/USD fares, daily calendar, airlines, flight numbers, transfers
 *  2. SerpAPI Google Flights (env.SERPAPI_KEY)
 *     - Real live schedules, layover details, and native multi-city / open-jaw search
 *
 * Security:
 *  - Strict CORS allowlist (no wildcard with credentials, no blind origin reflection)
 *  - Strict IATA / ISO date / currency validation
 *  - Hardcoded upstream hosts only (no SSRF)
 *  - Upstream fetch timeouts + Cloudflare edge caching
 */

const IATA_RE = /^[A-Z]{3}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_CURRENCIES = new Set(['RUB', 'EUR', 'USD']);
const UPSTREAM_TIMEOUT_MS = 12000;

function getAllowedOrigin(request, env) {
  const origin = request.headers.get('Origin') || '';
  const configured = (env.ALLOWED_ORIGIN || 'https://severoff03.github.io').replace(/\/+$/, '');
  if (origin === configured) return origin;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return null;
}

function buildCorsHeaders(allowedOrigin) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Vary': 'Origin',
    'X-Content-Type-Options': 'nosniff'
  };
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
    headers['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return headers;
}

function jsonResponse(payload, status, allowedOrigin, cacheSeconds = 0) {
  const headers = buildCorsHeaders(allowedOrigin);
  if (cacheSeconds > 0 && status === 200) {
    headers['Cache-Control'] = `public, max-age=${cacheSeconds}`;
  } else {
    headers['Cache-Control'] = 'no-store';
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

function validateCurrency(raw) {
  const c = String(raw || 'RUB').toUpperCase();
  return ALLOWED_CURRENCIES.has(c) ? c : 'RUB';
}

function validateLegs(legsRaw) {
  if (!legsRaw || legsRaw.length > 1000) return null;
  let parsed;
  try {
    parsed = JSON.parse(legsRaw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 4) return null;

  const clean = [];
  for (const leg of parsed) {
    const from = String(leg?.from || '').toUpperCase();
    const to = String(leg?.to || '').toUpperCase();
    const date = String(leg?.date || '');
    if (!IATA_RE.test(from) || !IATA_RE.test(to) || !ISO_DATE_RE.test(date)) {
      return null;
    }
    clean.push({ from, to, date });
  }
  return clean;
}

async function fetchJsonWithTimeout(url, headers = {}) {
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    cf: { cacheTtl: 300, cacheEverything: true }
  });
  if (!res.ok) {
    throw new Error(`Upstream HTTP ${res.status}`);
  }
  return res.json();
}

/**
 * Fetch Travelpayouts Aviasales v3 prices_for_dates for a single segment
 */
async function fetchTravelpayoutsPrices({ origin, destination, departureAt, returnAt, currency, oneWay, limit, token }) {
  const params = new URLSearchParams({
    origin,
    destination,
    currency: currency.toLowerCase(),
    sorting: 'price',
    direct: 'false',
    one_way: oneWay ? 'true' : 'false',
    limit: String(Math.min(30, Math.max(1, limit || 20))),
    page: '1'
  });
  if (departureAt) params.set('departure_at', departureAt);
  if (returnAt && !oneWay) params.set('return_at', returnAt);

  const url = `https://api.travelpayouts.com/aviasales/v3/prices_for_dates?${params.toString()}`;
  const data = await fetchJsonWithTimeout(url, { 'X-Access-Token': token });
  return Array.isArray(data?.data) ? data.data : [];
}

/**
 * Fetch Travelpayouts grouped_prices (monthly/daily cheapest map)
 */
async function fetchTravelpayoutsGrouped({ origin, destination, departureAt, returnAt, currency, token }) {
  const params = new URLSearchParams({
    origin,
    destination,
    currency: currency.toLowerCase(),
    group_by: 'departure_at',
    direct: 'false'
  });
  if (departureAt) params.set('departure_at', departureAt);
  if (returnAt) params.set('return_at', returnAt);

  const url = `https://api.travelpayouts.com/aviasales/v3/grouped_prices?${params.toString()}`;
  const data = await fetchJsonWithTimeout(url, { 'X-Access-Token': token });
  return data?.data && typeof data.data === 'object' ? data.data : {};
}

/**
 * Fetch SerpAPI Google Flights (supports oneway, roundtrip, and native multi-city)
 */
async function fetchSerpApiFlights({ tripType, legs, currency, apiKey }) {
  const params = new URLSearchParams({
    engine: 'google_flights',
    currency,
    hl: 'ru',
    gl: 'ru',
    api_key: apiKey
  });

  if (tripType === 'oneway' || legs.length === 1) {
    params.set('type', '2');
    params.set('departure_id', legs[0].from);
    params.set('arrival_id', legs[0].to);
    params.set('outbound_date', legs[0].date);
  } else if (tripType === 'roundtrip' && legs.length === 2) {
    params.set('type', '1');
    params.set('departure_id', legs[0].from);
    params.set('arrival_id', legs[0].to);
    params.set('outbound_date', legs[0].date);
    params.set('return_date', legs[1].date);
  } else {
    params.set('type', '3');
    params.set(
      'multi_city_json',
      JSON.stringify(legs.map((l) => ({
        departure_id: l.from,
        arrival_id: l.to,
        date: l.date
      })))
    );
  }

  const url = `https://serpapi.com/search.json?${params.toString()}`;
  const data = await fetchJsonWithTimeout(url);
  const rawFlights = [
    ...(Array.isArray(data?.best_flights) ? data.best_flights : []),
    ...(Array.isArray(data?.other_flights) ? data.other_flights : [])
  ];

  return rawFlights.slice(0, 12).map((item, idx) => {
    const segments = Array.isArray(item.flights) ? item.flights : [];
    const layovers = Array.isArray(item.layovers) ? item.layovers : [];
    const firstSeg = segments[0] || {};
    const lastSeg = segments[segments.length - 1] || firstSeg;

    return {
      id: `serp-${idx}`,
      source: 'Google Flights',
      sourceKey: 'google_flights',
      price: Number(item.price) || 0,
      currency,
      airlineCode: (firstSeg.flight_number || '').split(' ')[0] || 'GF',
      airlineName: firstSeg.airline || 'Google Flights',
      totalDurationMin: Number(item.total_duration) || 0,
      stops: Math.max(0, segments.length - 1),
      layovers: layovers.map((lv) => ({
        airportCode: lv.id || '',
        airportName: lv.name || '',
        durationMin: Number(lv.duration) || 0,
        overnight: Boolean(lv.overnight)
      })),
      legs: segments.map((s) => ({
        from: s.departure_airport?.id || '',
        fromName: s.departure_airport?.name || '',
        to: s.arrival_airport?.id || '',
        toName: s.arrival_airport?.name || '',
        departureTime: s.departure_airport?.time || '',
        arrivalTime: s.arrival_airport?.time || '',
        durationMin: Number(s.duration) || 0,
        flightNumber: s.flight_number || '',
        airline: s.airline || ''
      })),
      bookingUrl: data?.search_metadata?.google_flights_url || ''
    };
  }).filter((f) => f.price > 0);
}

async function handleHealth(env, allowedOrigin) {
  return jsonResponse({
    ok: true,
    providers: {
      travelpayouts: Boolean(env.TRAVELPAYOUTS_TOKEN),
      serpapi: Boolean(env.SERPAPI_KEY)
    },
    timestamp: new Date().toISOString()
  }, 200, allowedOrigin, 60);
}

/**
 * GET /api/calendar?tripType=roundtrip|oneway|multicity&currency=RUB&months=2026-12,2027-01&legs=[{"from":"MOW","to":"OSA","stayAfter":10},{"from":"TYO","to":"MOW","stayAfter":0}]
 */
async function handleCalendar(url, env, allowedOrigin) {
  if (!env.TRAVELPAYOUTS_TOKEN) {
    return jsonResponse({
      ok: false,
      error: 'TRAVELPAYOUTS_TOKEN is not configured on this Worker'
    }, 503, allowedOrigin);
  }

  const currency = validateCurrency(url.searchParams.get('currency'));
  const tripType = url.searchParams.get('tripType') || 'roundtrip';
  const monthsParam = (url.searchParams.get('months') || '').split(',').filter((m) => /^\d{4}-\d{2}$/.test(m)).slice(0, 4);
  const origin = String(url.searchParams.get('origin') || '').toUpperCase();
  const destination = String(url.searchParams.get('destination') || '').toUpperCase();

  if (!monthsParam.length) {
    return jsonResponse({ ok: false, error: 'Missing valid months parameter (YYYY-MM)' }, 400, allowedOrigin);
  }

  // For standard oneway / roundtrip
  if (tripType === 'oneway' || tripType === 'roundtrip') {
    if (!IATA_RE.test(origin) || !IATA_RE.test(destination)) {
      return jsonResponse({ ok: false, error: 'Invalid origin or destination IATA code' }, 400, allowedOrigin);
    }

    const dayMap = {};
    await Promise.all(monthsParam.map(async (ym) => {
      const grouped = await fetchTravelpayoutsGrouped({
        origin,
        destination,
        departureAt: ym,
        currency,
        token: env.TRAVELPAYOUTS_TOKEN
      });
      for (const [dateKey, entry] of Object.entries(grouped)) {
        if (!ISO_DATE_RE.test(dateKey) || !entry?.price) continue;
        const p = Number(entry.price);
        if (!dayMap[dateKey] || p < dayMap[dateKey].price) {
          dayMap[dateKey] = {
            price: p,
            airline: entry.airline || '',
            transfers: Number(entry.transfers ?? 0),
            returnAt: entry.return_at ? String(entry.return_at).slice(0, 10) : null,
            link: entry.link ? `https://www.aviasales.ru${entry.link}` : null
          };
        }
      }
    }));

    return jsonResponse({
      ok: true,
      source: 'Aviasales (Travelpayouts API v3)',
      currency,
      days: dayMap
    }, 200, allowedOrigin, 300);
  }

  // For multi-city: fetch one-way calendar prices for each leg and combine on matching dates
  const segsRaw = url.searchParams.get('segments') || '[]';
  if (segsRaw.length > 1000) {
    return jsonResponse({ ok: false, error: 'Segments parameter too large' }, 400, allowedOrigin);
  }
  let segs;
  try {
    segs = JSON.parse(segsRaw);
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid segments JSON' }, 400, allowedOrigin);
  }
  if (!Array.isArray(segs) || segs.length < 2 || segs.length > 4) {
    return jsonResponse({ ok: false, error: 'Segments must contain 2..4 legs' }, 400, allowedOrigin);
  }
  for (const s of segs) {
    if (!IATA_RE.test(String(s.from || '').toUpperCase()) || !IATA_RE.test(String(s.to || '').toUpperCase())) {
      return jsonResponse({ ok: false, error: 'Invalid segment IATA code' }, 400, allowedOrigin);
    }
    const stay = Number(s.stayAfter || 0);
    if (!Number.isFinite(stay) || stay < 0 || stay > 60) {
      return jsonResponse({ ok: false, error: 'Invalid stayAfter value' }, 400, allowedOrigin);
    }
  }

  const legMaps = await Promise.all(segs.map(async (s) => {
    const map = {};
    await Promise.all(monthsParam.map(async (ym) => {
      const rows = await fetchTravelpayoutsPrices({
        origin: s.from.toUpperCase(),
        destination: s.to.toUpperCase(),
        departureAt: ym,
        currency,
        oneWay: true,
        limit: 30,
        token: env.TRAVELPAYOUTS_TOKEN
      });
      for (const row of rows) {
        const dKey = String(row.departure_at || '').slice(0, 10);
        if (!ISO_DATE_RE.test(dKey) || !row.price) continue;
        const p = Number(row.price);
        if (!map[dKey] || p < map[dKey].price) {
          map[dKey] = { price: p, airline: row.airline || '', transfers: Number(row.transfers ?? 0) };
        }
      }
    }));
    return map;
  }));

  const combined = {};
  const firstLegDates = Object.keys(legMaps[0]);
  for (const startIso of firstLegDates) {
    let total = legMaps[0][startIso].price;
    let offset = Number(segs[0].stayAfter) || 0;
    let valid = true;
    const startDt = new Date(`${startIso}T00:00:00Z`);

    for (let i = 1; i < segs.length; i++) {
      const nextDt = new Date(startDt.getTime() + offset * 86400000);
      const nextIso = nextDt.toISOString().slice(0, 10);
      const match = legMaps[i][nextIso];
      if (!match) {
        valid = false;
        break;
      }
      total += match.price;
      offset += Number(segs[i].stayAfter) || 0;
    }

    if (valid) {
      combined[startIso] = {
        price: total,
        airline: legMaps[0][startIso].airline,
        transfers: legMaps[0][startIso].transfers,
        combinedOneWay: true
      };
    }
  }

  return jsonResponse({
    ok: true,
    source: 'Aviasales (Travelpayouts API v3 • сумма плеч)',
    currency,
    days: combined
  }, 200, allowedOrigin, 300);
}

/**
 * GET /api/flights?tripType=...&currency=RUB&legs=[{"from":"MOW","to":"OSA","date":"2027-01-12"},...]
 */
async function handleFlights(url, env, allowedOrigin) {
  const currency = validateCurrency(url.searchParams.get('currency'));
  const tripType = url.searchParams.get('tripType') || 'roundtrip';
  const legs = validateLegs(url.searchParams.get('legs'));

  if (!legs) {
    return jsonResponse({ ok: false, error: 'Invalid or missing legs JSON' }, 400, allowedOrigin);
  }

  const results = [];
  const sourcesUsed = [];
  const errors = [];

  // 1. Prefer SerpAPI Google Flights if configured (true live multi-city + layover details)
  if (env.SERPAPI_KEY) {
    try {
      const serpFlights = await fetchSerpApiFlights({
        tripType,
        legs,
        currency,
        apiKey: env.SERPAPI_KEY
      });
      if (serpFlights.length) {
        results.push(...serpFlights);
        sourcesUsed.push('Google Flights');
      }
    } catch (err) {
      errors.push(`Google Flights: ${err.message}`);
    }
  }

  // 2. Travelpayouts Aviasales Data API v3
  if (env.TRAVELPAYOUTS_TOKEN) {
    try {
      if (tripType === 'oneway' || legs.length === 1) {
        const rows = await fetchTravelpayoutsPrices({
          origin: legs[0].from,
          destination: legs[0].to,
          departureAt: legs[0].date,
          currency,
          oneWay: true,
          limit: 12,
          token: env.TRAVELPAYOUTS_TOKEN
        });
        rows.forEach((r, idx) => {
          results.push({
            id: `tp-ow-${idx}`,
            source: 'Aviasales',
            sourceKey: 'aviasales',
            price: Number(r.price) || 0,
            currency,
            airlineCode: r.airline || 'AS',
            airlineName: r.airline || 'Aviasales',
            totalDurationMin: Number(r.duration_to || r.duration || 0),
            stops: Number(r.transfers ?? 0),
            layovers: [],
            legs: [{
              from: r.origin_airport || r.origin || legs[0].from,
              fromName: r.origin || legs[0].from,
              to: r.destination_airport || r.destination || legs[0].to,
              toName: r.destination || legs[0].to,
              departureTime: r.departure_at || legs[0].date,
              arrivalTime: '',
              durationMin: Number(r.duration_to || r.duration || 0),
              flightNumber: r.flight_number ? `${r.airline || ''}-${r.flight_number}` : '',
              airline: r.airline || '',
              transfers: Number(r.transfers ?? 0)
            }],
            bookingUrl: r.link ? `https://www.aviasales.ru${r.link}` : ''
          });
        });
        if (rows.length) sourcesUsed.push('Aviasales');
      } else if (tripType === 'roundtrip' && legs.length === 2) {
        const rows = await fetchTravelpayoutsPrices({
          origin: legs[0].from,
          destination: legs[0].to,
          departureAt: legs[0].date,
          returnAt: legs[1].date,
          currency,
          oneWay: false,
          limit: 12,
          token: env.TRAVELPAYOUTS_TOKEN
        });
        rows.forEach((r, idx) => {
          results.push({
            id: `tp-rt-${idx}`,
            source: 'Aviasales',
            sourceKey: 'aviasales',
            price: Number(r.price) || 0,
            currency,
            airlineCode: r.airline || 'AS',
            airlineName: r.airline || 'Aviasales',
            totalDurationMin: Number(r.duration || ((r.duration_to || 0) + (r.duration_back || 0))),
            stops: Math.max(Number(r.transfers ?? 0), Number(r.return_transfers ?? 0)),
            layovers: [],
            legs: [
              {
                from: r.origin_airport || r.origin || legs[0].from,
                fromName: r.origin || legs[0].from,
                to: r.destination_airport || r.destination || legs[0].to,
                toName: r.destination || legs[0].to,
                departureTime: r.departure_at || legs[0].date,
                arrivalTime: '',
                durationMin: Number(r.duration_to || 0),
                flightNumber: r.flight_number ? `${r.airline || ''}-${r.flight_number}` : '',
                airline: r.airline || '',
                transfers: Number(r.transfers ?? 0)
              },
              {
                from: r.destination_airport || r.destination || legs[1].from,
                fromName: r.destination || legs[1].from,
                to: r.origin_airport || r.origin || legs[1].to,
                toName: r.origin || legs[1].to,
                departureTime: r.return_at || legs[1].date,
                arrivalTime: '',
                durationMin: Number(r.duration_back || 0),
                flightNumber: '',
                airline: r.airline || '',
                transfers: Number(r.return_transfers ?? 0)
              }
            ],
            bookingUrl: r.link ? `https://www.aviasales.ru${r.link}` : ''
          });
        });
        if (rows.length) sourcesUsed.push('Aviasales');
      } else {
        // Multi-city / Open-jaw: fetch real one-way offers per leg and pair top cheapest real tickets
        const perLegRows = await Promise.all(
          legs.map((leg) =>
            fetchTravelpayoutsPrices({
              origin: leg.from,
              destination: leg.to,
              departureAt: leg.date,
              currency,
              oneWay: true,
              limit: 6,
              token: env.TRAVELPAYOUTS_TOKEN
            })
          )
        );
        const minCount = Math.min(...perLegRows.map((arr) => arr.length));
        for (let k = 0; k < Math.min(minCount, 5); k++) {
          const picked = perLegRows.map((arr) => arr[k]);
          const totalPrice = picked.reduce((s, r) => s + (Number(r.price) || 0), 0);
          const totalDur = picked.reduce((s, r) => s + (Number(r.duration_to || r.duration || 0)), 0);
          const maxStops = Math.max(...picked.map((r) => Number(r.transfers ?? 0)));
          results.push({
            id: `tp-mc-${k}`,
            source: 'Aviasales (раздельные плечи)',
            sourceKey: 'aviasales',
            price: totalPrice,
            currency,
            airlineCode: picked[0].airline || 'AS',
            airlineName: [...new Set(picked.map((p) => p.airline).filter(Boolean))].join(' + ') || 'Aviasales',
            totalDurationMin: totalDur,
            stops: maxStops,
            layovers: [],
            legs: picked.map((r, legIdx) => ({
              from: r.origin_airport || r.origin || legs[legIdx].from,
              fromName: r.origin || legs[legIdx].from,
              to: r.destination_airport || r.destination || legs[legIdx].to,
              toName: r.destination || legs[legIdx].to,
              departureTime: r.departure_at || legs[legIdx].date,
              arrivalTime: '',
              durationMin: Number(r.duration_to || r.duration || 0),
              flightNumber: r.flight_number ? `${r.airline || ''}-${r.flight_number}` : '',
              airline: r.airline || '',
              transfers: Number(r.transfers ?? 0),
              bookingUrl: r.link ? `https://www.aviasales.ru${r.link}` : ''
            })),
            bookingUrl: ''
          });
        }
        if (minCount > 0) sourcesUsed.push('Aviasales');
      }
    } catch (err) {
      errors.push(`Aviasales: ${err.message}`);
    }
  }

  results.sort((a, b) => a.price - b.price);

  return jsonResponse({
    ok: true,
    currency,
    sourcesUsed: [...new Set(sourcesUsed)],
    flights: results,
    errors: errors.length ? errors : undefined,
    fetchedAt: new Date().toISOString()
  }, 200, allowedOrigin, 180);
}

export default {
  async fetch(request, env) {
    const allowedOrigin = getAllowedOrigin(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: buildCorsHeaders(allowedOrigin) });
    }
    if (request.method !== 'GET') {
      return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, allowedOrigin);
    }

    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/health') {
        return await handleHealth(env, allowedOrigin);
      }
      if (url.pathname === '/api/calendar') {
        return await handleCalendar(url, env, allowedOrigin);
      }
      if (url.pathname === '/api/flights') {
        return await handleFlights(url, env, allowedOrigin);
      }
      return jsonResponse({ ok: false, error: 'Not found' }, 404, allowedOrigin);
    } catch (err) {
      return jsonResponse({ ok: false, error: 'Upstream request failed' }, 502, allowedOrigin);
    }
  }
};
