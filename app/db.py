"""Database access and routing logic for FloodZone Hospital Finder."""

import math
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
import psycopg2
import requests
import openrouteservice
import polyline
from shapely.wkt import loads
from shapely.geometry import LineString, Point, box, mapping
from shapely.ops import unary_union

from config import DATABASE, ORS_API_KEY, MAX_HOSPITALS_TO_CHECK

BATCH_SIZE = 5


class RoutingError(Exception):
    """Raised when a search cannot produce a usable answer."""


# ------------------------------------------------------------------
# Helpers
# ------------------------------------------------------------------

def get_db_connection():
    return psycopg2.connect(**DATABASE)


def get_ors_client():
    # retry_over_query_limit=False: when OpenRouteService says "too many
    # requests", stop immediately instead of retrying for a whole minute
    # (the retries only add more requests and can get you blocked).
    return openrouteservice.Client(key=ORS_API_KEY, retry_over_query_limit=False, timeout=20)


# The free plan allows about 40 route requests per minute. We stay safely
# below that by spacing requests out ourselves.
REQUESTS_PER_MINUTE = 30
_request_times = []


def _wait_for_quota():
    now = time.time()
    while _request_times and now - _request_times[0] > 60:
        _request_times.pop(0)
    if len(_request_times) >= REQUESTS_PER_MINUTE:
        wait = 60 - (now - _request_times[0])
        if wait > 15:
            raise RuntimeError(f'429 rate limit: please wait about {int(wait)} seconds before searching again.')
        time.sleep(max(0, wait))
    _request_times.append(time.time())


def fetch_nearest_hospitals(lng, lat, limit=BATCH_SIZE, offset=0):
    """Hospitals ordered by straight-line distance from the user."""
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT id, name, address, phone_no,
                       ST_X(location::geometry) AS lng,
                       ST_Y(location::geometry) AS lat
                FROM hospitals
                ORDER BY location <-> ST_SetSRID(ST_Point(%s, %s), 4326)::geography
                LIMIT %s OFFSET %s;
            """, (lng, lat, limit, offset))
            rows = cur.fetchall()
    return [
        {'id': r[0], 'name': r[1], 'address': r[2], 'telephone': r[3], 'lng': r[4], 'lat': r[5]}
        for r in rows
    ]


def fetch_flood_zone_shapes():
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT ST_AsText(area) FROM flood_zones")
            return [loads(row[0]) for row in cur.fetchall()]


# ------------------------------------------------------------------
# Route memory: the same request within 10 minutes is answered from
# memory instead of calling OpenRouteService again. This keeps the app
# well under the free API limit during testing and demos.
# ------------------------------------------------------------------

CACHE_SECONDS = 600
_route_cache = {}


def _cache_key(start, end, avoid):
    rounded = lambda p: (round(p[0], 5), round(p[1], 5))
    return (rounded(start), rounded(end), avoid.wkt if avoid is not None else None)


def get_route(client, start, end, avoid=None):
    key = _cache_key(start, end, avoid)
    hit = _route_cache.get(key)
    if hit and time.time() - hit[0] < CACHE_SECONDS:
        return hit[1]
    _wait_for_quota()
    route = _fetch_route(client, start, end, avoid)
    _route_cache[key] = (time.time(), route)
    if len(_route_cache) > 500:          # keep memory small
        oldest = sorted(_route_cache, key=lambda k: _route_cache[k][0])[:100]
        for k in oldest:
            _route_cache.pop(k, None)
    return route


def _fetch_route(client, start, end, avoid=None):
    """Driving route from start to end ((lng, lat) tuples).

    avoid: optional shapely (Multi)Polygon. When given, OpenRouteService
    plans a detour that does not enter those areas (real rerouting).
    """
    params = dict(coordinates=[start, end], profile='driving-car',
                  format='geojson', instructions=True)
    if avoid is not None:
        params['options'] = {'avoid_polygons': mapping(avoid)}
    result = client.directions(**params)
    feature = result['features'][0]
    coords = feature['geometry']['coordinates']
    summary = feature['properties'].get('summary', {})
    segments = feature['properties'].get('segments', [])
    steps = []
    for seg in segments:
        for s in seg.get('steps', []):
            steps.append({
                'instruction': s.get('instruction', ''),
                'distance': round(s.get('distance', 0)),
                'duration': round(s.get('duration', 0)),
            })
    return {
        'line': LineString(coords),
        'distance': float(summary.get('distance', 0)),   # metres
        'duration': float(summary.get('duration', 0)),   # seconds
        'steps': steps,
        'polyline': polyline.encode([(c[1], c[0]) for c in coords]),
    }


def _result(hospital, route, blocked, rerouted=False):
    return {
        'name': hospital['name'],
        'address': hospital['address'],
        'telephone': hospital['telephone'],
        'lat': hospital['lat'],
        'lng': hospital['lng'],
        'distance': route['distance'],
        'duration': route['duration'],
        'steps': route['steps'],
        'route_polyline': route['polyline'],
        'blocked': blocked,
        'rerouted': rerouted,          # True = detour planned around the flood
        'color': 'red' if blocked else 'green',
    }


def _zones_near(flood_zones, start, hospitals, margin=0.15):
    """Only the flood zones near this trip (keeps the API request small)."""
    xs = [start[0]] + [h['lng'] for h in hospitals]
    ys = [start[1]] + [h['lat'] for h in hospitals]
    area = box(min(xs) - margin, min(ys) - margin, max(xs) + margin, max(ys) + margin)
    near = [z for z in flood_zones if z.intersects(area)]
    # merge overlapping zones so the request is one clean shape
    return unary_union(near) if near else None


# ------------------------------------------------------------------
# Main search: computes both answers while sharing API calls
# ------------------------------------------------------------------

FLOOD_MARGIN_DEG = 0.0003      # about 30 m: a point this close to a flood area counts as flooded
MAX_END_GAP_M = 250            # a route must finish within 250 m of the destination


def _in_flood(lng, lat, zones):
    """True if the point is inside (or right at the edge of) any flood area."""
    spot = Point(lng, lat).buffer(FLOOD_MARGIN_DEG)
    return any(z.intersects(spot) for z in zones)


def _gap_metres(route, end):
    """Straight-line distance between where a route finishes and the real destination."""
    lng1, lat1 = route['line'].coords[-1]
    lng2, lat2 = end
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 6371000 * 2 * math.asin(math.sqrt(a))


def _split_zones(start, flood_zones):
    """Separate the flood areas the user is standing in from the others.

    If the user is already inside a flood area, every route must leave it,
    so that area cannot "block" a route (and the routing API refuses to
    avoid an area that contains the start point).
    """
    here = [z for z in flood_zones if z.intersects(Point(start))]
    others = [z for z in flood_zones if not z.intersects(Point(start))]
    return here, others


def _is_connection_error(error_text):
    t = error_text.lower()
    return any(w in t for w in ('connection refused', 'failed to establish', 'max retries', 'timed out',
                                'name or service not known', 'nodename nor servname'))


def _is_rate_limit(error_text):
    t = error_text.lower()
    return '429' in t or 'rate limit' in t or 'quota' in t


def _explain(error_text):
    """Turn a raw routing error into a message a user can act on."""
    t = error_text.lower()
    if _is_connection_error(error_text):
        return ('Cannot reach the routing service (OpenRouteService). Check your internet connection. '
                'If you sent many searches quickly, the service may block you for a while; wait and try again.')
    if '403' in t or 'forbidden' in t or 'disallowed' in t or 'invalid' in t and 'key' in t:
        return 'The OpenRouteService API key was rejected. Check ORS_API_KEY in config.py.'
    if _is_rate_limit(error_text):
        return ('OpenRouteService free limit reached (too many route requests per minute). '
                'Wait about one minute, then search again. Repeated searches are remembered, so they are free.')
    return f'Could not calculate any route. {error_text}'


def _safe_route_for(client, start, end, all_zones, blocking_zones, avoid):
    """Normal route plus, if it is flooded, a detour around the flood.

    Returns (normal_route, safe_route_or_None, status) where status is
    'clear', 'detour', 'blocked' (no way around the water) or
    'flooded' (the destination itself is inside a flood area).
    Raises if even the normal route fails.
    """
    normal = get_route(client, start, end)

    # A hospital or shelter standing in flood water is never "safe",
    # even if a route can reach the edge of the flood.
    if _in_flood(end[0], end[1], all_zones):
        return normal, None, 'flooded'

    if not any(normal['line'].intersects(z) for z in blocking_zones):
        return normal, normal, 'clear'
    if avoid is not None:
        try:
            detour = get_route(client, start, end, avoid=avoid)
            reaches = _gap_metres(detour, end) <= MAX_END_GAP_M
            if reaches and not any(detour['line'].intersects(z) for z in blocking_zones):
                return normal, detour, 'detour'
        except Exception as e:
            # e.g. flood area too large for the free API
            print(f"Detour failed: {e}")
    return normal, None, 'blocked'


def search_hospitals(user_lng, user_lat):
    """Nearest hospital without flooding, with flooding, and the top 3 options.

    1. The 5 closest hospitals are routed normally ("without flood").
    2. For every route that crosses a flood area, a detour is requested
       that avoids the flood polygons (real rerouting).
    3. The shortest flood-safe route wins. If none of the 5 can be
       reached, the next 5 hospitals are tried (up to MAX_HOSPITALS_TO_CHECK).
    4. All checked hospitals are ranked by travel time -> top 3 alternatives.
    """
    client = get_ors_client()
    start = (user_lng, user_lat)
    flood_zones = fetch_flood_zone_shapes()
    start_zones, blocking_zones = _split_zones(start, flood_zones)

    candidates = []       # dicts: hospital, normal, safe, status
    errors = []
    offset = 0

    while offset < MAX_HOSPITALS_TO_CHECK:
        batch = fetch_nearest_hospitals(user_lng, user_lat, BATCH_SIZE, offset)
        if not batch:
            break
        avoid = _zones_near(blocking_zones, start, batch) if blocking_zones else None
        for h in batch:
            try:
                normal, safe, status = _safe_route_for(
                    client, start, (h['lng'], h['lat']), flood_zones, blocking_zones, avoid)
            except Exception as e:   # one bad route must not break the search
                errors.append(str(e))
                print(f"Route failed for {h['name']}: {e}")
                if _is_connection_error(str(e)) or _is_rate_limit(str(e)):
                    # the routing service cannot be reached at all:
                    # stop now instead of trying every other hospital
                    raise RoutingError(_explain(str(e)))
                continue
            candidates.append({'hospital': h, 'normal': normal, 'safe': safe, 'status': status})

        if any(c['safe'] for c in candidates):
            break
        offset += BATCH_SIZE   # was "offset += 3" -> re-checked hospitals twice

    if not candidates:
        raise RoutingError(_explain(errors[0]) if errors else 'No hospitals found near this location.')

    nearest = min(candidates, key=lambda c: c['normal']['distance'])
    without_flood = _result(nearest['hospital'], nearest['normal'], nearest['status'] != 'clear')
    without_flood['status'] = nearest['status']

    safe = [c for c in candidates if c['safe']]
    with_flood = None
    if safe:
        best = min(safe, key=lambda c: c['safe']['distance'])
        with_flood = _result(best['hospital'], best['safe'], False, best['status'] == 'detour')
        with_flood['status'] = best['status']

    # Top 3 by travel time: reachable hospitals first, then blocked ones
    def rank_key(c):
        route = c['safe'] or c['normal']
        return (c['safe'] is None, route['duration'])

    alternatives = []
    for c in sorted(candidates, key=rank_key)[:3]:
        route = c['safe'] or c['normal']
        item = _result(c['hospital'], route, c['safe'] is None, c['status'] == 'detour')
        item['status'] = c['status']
        alternatives.append(item)

    return {
        'withoutFlood': without_flood,
        'withFlood': with_flood,          # None => no flood-safe route found
        'alternatives': alternatives,
        'floodZoneCount': len(flood_zones),
        'hospitalsChecked': len(candidates),
        'startInFlood': bool(start_zones),
    }


def route_to_point(user_lng, user_lat, dest_lng, dest_lat, name='Destination'):
    """Flood-aware route to any point (used for shelters)."""
    client = get_ors_client()
    start, end = (user_lng, user_lat), (dest_lng, dest_lat)
    flood_zones = fetch_flood_zone_shapes()
    start_zones, blocking_zones = _split_zones(start, flood_zones)
    dest = {'name': name, 'address': '', 'telephone': '', 'lat': dest_lat, 'lng': dest_lng}
    avoid = _zones_near(blocking_zones, start, [dest]) if blocking_zones else None
    normal, safe, status = _safe_route_for(client, start, end, flood_zones, blocking_zones, avoid)
    item = _result(dest, safe or normal, safe is None, status == 'detour')
    item['status'] = status
    item['startInFlood'] = bool(start_zones)
    return item


# Kept so the old endpoints still work
def get_nearest_hospital_without_flood(user_longitude, user_latitude):
    return search_hospitals(user_longitude, user_latitude)['withoutFlood']


def get_nearest_hospital_with_flood(user_longitude, user_latitude):
    return search_hospitals(user_longitude, user_latitude)['withFlood']


# ------------------------------------------------------------------
# Address search (geocoding)
# ------------------------------------------------------------------

_geocode_cache = {}


def geocode_address(text):
    key = text.strip().lower()
    if key in _geocode_cache:
        return _geocode_cache[key]
    client = get_ors_client()
    _wait_for_quota()
    result = client.pelias_search(text=text, size=5, country='US')
    places = []
    for f in result.get('features', []):
        lng, lat = f['geometry']['coordinates']
        places.append({'label': f['properties'].get('label', text), 'lat': lat, 'lng': lng})
    _geocode_cache[key] = places
    return places


# ------------------------------------------------------------------
# Hospitals & flood zones
# ------------------------------------------------------------------

def fetch_all_hospitals():
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("""
                SELECT name, address, phone_no,
                       ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng
                FROM hospitals;
            """)
            rows = cur.fetchall()
    return [{'name': r[0], 'address': r[1], 'telephone': r[2], 'lat': r[3], 'lng': r[4]} for r in rows]


def add_flood_region(wkt):
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO flood_zones (area) VALUES (ST_GeomFromText(%s, 4326)) RETURNING id",
                (wkt,))
            new_id = cur.fetchone()[0]
        conn.commit()
    return new_id


def fetch_flood_regions():
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, ST_AsGeoJSON(area) FROM flood_zones;")
            return cur.fetchall()


def delete_flood_region(region_id):
    with get_db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM flood_zones WHERE id = %s;", (region_id,))
            deleted = cur.rowcount
        conn.commit()
    return deleted


# ------------------------------------------------------------------
# Live weather & official alerts (free, no API key)
# ------------------------------------------------------------------

WEATHER_CODES = {
    0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
    45: 'Fog', 48: 'Freezing fog', 51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle',
    61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Heavy freezing rain',
    71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains',
    80: 'Light rain showers', 81: 'Rain showers', 82: 'Violent rain showers',
    85: 'Snow showers', 86: 'Heavy snow showers', 95: 'Thunderstorm',
    96: 'Thunderstorm with hail', 99: 'Severe thunderstorm with hail',
}


def fetch_weather(lat, lng):
    """Current conditions (Open-Meteo) + active alerts (US National Weather Service)."""
    headers = {'User-Agent': 'FloodZoneHospitalFinder (student project)'}
    out = {'current': None, 'alerts': [], 'alertsAvailable': True}

    try:
        r = requests.get('https://api.open-meteo.com/v1/forecast', timeout=8, params={
            'latitude': lat, 'longitude': lng,
            'current': 'temperature_2m,precipitation,weather_code,wind_speed_10m',
            'temperature_unit': 'fahrenheit', 'wind_speed_unit': 'mph', 'precipitation_unit': 'inch',
        })
        r.raise_for_status()
        cur = r.json().get('current', {})
        out['current'] = {
            'temperature': cur.get('temperature_2m'),
            'precipitation': cur.get('precipitation'),
            'wind': cur.get('wind_speed_10m'),
            'description': WEATHER_CODES.get(cur.get('weather_code'), 'Unknown'),
        }
    except Exception as e:
        print('Weather failed:', e)

    try:
        r = requests.get('https://api.weather.gov/alerts/active', timeout=8, headers=headers,
                         params={'point': f'{lat:.4f},{lng:.4f}'})
        r.raise_for_status()
        for f in r.json().get('features', []):
            p = f.get('properties', {})
            event = p.get('event', 'Weather alert')
            out['alerts'].append({
                'event': event,
                'headline': p.get('headline') or event,
                'severity': p.get('severity', 'Unknown'),
                'area': p.get('areaDesc', ''),
                'expires': p.get('expires') or p.get('ends'),
                'isFlood': 'flood' in event.lower(),
            })
        # flood alerts first, then by severity
        order = {'Extreme': 0, 'Severe': 1, 'Moderate': 2, 'Minor': 3}
        out['alerts'].sort(key=lambda a: (not a['isFlood'], order.get(a['severity'], 4)))
    except Exception as e:
        # outside the USA, or the service is down
        print('Alerts failed:', e)
        out['alertsAvailable'] = False

    return out


# ------------------------------------------------------------------
# Shelters & evacuation points (OpenStreetMap via Overpass API)
# ------------------------------------------------------------------

OVERPASS_SERVERS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
]
SHELTER_CACHE_SECONDS = 3600
GRID = 0.05                     # areas are snapped to a 0.05 degree grid (about 5 km) so they can be reused
_shelter_cache = {}


def _shelter_type(tags):
    if tags.get('emergency') == 'assembly_point':
        return 'evacuation'
    if tags.get('social_facility') == 'shelter' or tags.get('shelter_type') == 'emergency':
        return 'shelter'
    return 'community'


def _ask_overpass(server, query):
    r = requests.post(server, data={'data': query}, timeout=30,
                      headers={'User-Agent': 'FloodZoneHospitalFinder (student project)'})
    r.raise_for_status()
    return r.json()


def fetch_shelters(south, west, north, east):
    """Shelters inside the area, snapped outward to a grid and cached for an hour.

    Both public Overpass servers are asked at the same time and the first
    good answer is used, because the free servers are often slow.
    """
    s = math.floor(south / GRID) * GRID
    w = math.floor(west / GRID) * GRID
    n = math.ceil(north / GRID) * GRID
    e = math.ceil(east / GRID) * GRID
    key = (round(s, 2), round(w, 2), round(n, 2), round(e, 2))
    bounds = {'south': key[0], 'west': key[1], 'north': key[2], 'east': key[3]}

    hit = _shelter_cache.get(key)
    if hit and time.time() - hit[0] < SHELTER_CACHE_SECONDS:
        return {'points': hit[1], 'bounds': bounds, 'cached': True}

    bbox = f'{key[0]},{key[1]},{key[2]},{key[3]}'
    # nodes and ways only (no relations) keeps the query light and fast
    query = f"""[out:json][timeout:20];
        (
          node["emergency"="assembly_point"]({bbox});
          way["emergency"="assembly_point"]({bbox});
          node["social_facility"="shelter"]({bbox});
          way["social_facility"="shelter"]({bbox});
          node["amenity"="community_centre"]({bbox});
          way["amenity"="community_centre"]({bbox});
        );
        out center qt 300;"""

    data, last_error = None, None
    pool = ThreadPoolExecutor(max_workers=len(OVERPASS_SERVERS))
    futures = [pool.submit(_ask_overpass, srv, query) for srv in OVERPASS_SERVERS]
    try:
        for f in as_completed(futures, timeout=35):
            try:
                data = f.result()
                break
            except Exception as ex:
                last_error = ex
    except Exception as ex:          # overall timeout
        last_error = ex
    pool.shutdown(wait=False, cancel_futures=True)
    if data is None:
        raise RuntimeError('All free shelter map servers are busy right now. Please try again in a minute.')

    points = []
    for el in data.get('elements', []):
        lat = el.get('lat') or (el.get('center') or {}).get('lat')
        lng = el.get('lon') or (el.get('center') or {}).get('lon')
        if lat is None or lng is None:
            continue
        tags = el.get('tags', {})
        street = ' '.join(x for x in [tags.get('addr:housenumber'), tags.get('addr:street')] if x)
        points.append({'id': f"{el['type']}/{el['id']}", 'lat': lat, 'lng': lng,
                       'name': tags.get('name'), 'type': _shelter_type(tags), 'street': street})
    _shelter_cache[key] = (time.time(), points)
    return {'points': points, 'bounds': bounds, 'cached': False}
