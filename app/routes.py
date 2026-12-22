from flask import render_template, request, jsonify
from shapely import wkt as shapely_wkt
from shapely.errors import ShapelyError

from config import ORS_API_KEY
from .db import (search_hospitals, RoutingError, _explain, geocode_address, fetch_all_hospitals,
                 route_to_point, fetch_weather, fetch_shelters,
                 add_flood_region, fetch_flood_regions, delete_flood_region)


def _error(message, status=400):
    return jsonify({'status': 'error', 'message': message}), status


def _read_coords():
    data = request.get_json(silent=True) or {}
    try:
        lng = float(data['longitude'])
        lat = float(data['latitude'])
    except (KeyError, TypeError, ValueError):
        return None
    if not (-180 <= lng <= 180 and -90 <= lat <= 90):
        return None
    return lng, lat


def init_routes(app):

    @app.route('/')
    def index():
        return render_template('index.html')

    # One search returns both "without flood" and "with flood" answers
    @app.route('/search', methods=['POST'])
    def search():
        coords = _read_coords()
        if coords is None:
            return _error('Please choose a valid location first.')
        if 'PASTE_YOUR' in ORS_API_KEY:
            return _error('OpenRouteService API key is missing. Add it in config.py.', 500)
        try:
            return jsonify({'status': 'success', **search_hospitals(*coords)})
        except RoutingError as e:
            return _error(str(e), 502)
        except Exception as e:
            print('Search failed:', e)
            return _error(f'Search failed: {e}', 500)

    # Old endpoints kept for compatibility
    @app.route('/search-without-flood', methods=['POST'])
    def search_hospital_without_flood():
        coords = _read_coords()
        if coords is None:
            return _error('Invalid location.')
        try:
            return jsonify({'nearestHospital': search_hospitals(*coords)['withoutFlood']})
        except Exception as e:
            return _error(str(e), 500)

    @app.route('/search-with-flood', methods=['POST'])
    def search_hospital_with_flood():
        coords = _read_coords()
        if coords is None:
            return _error('Invalid location.')
        try:
            return jsonify({'nearestHospital': search_hospitals(*coords)['withFlood']})
        except Exception as e:
            return _error(str(e), 500)

    # Flood-aware route to any point, e.g. a shelter
    @app.route('/route-to', methods=['POST'])
    def route_to():
        coords = _read_coords()
        data = request.get_json(silent=True) or {}
        try:
            dest_lng = float(data['destLongitude'])
            dest_lat = float(data['destLatitude'])
        except (KeyError, TypeError, ValueError):
            return _error('Invalid destination.')
        if coords is None:
            return _error('Please choose a valid starting point first.')
        name = str(data.get('name') or 'Destination')[:120]
        try:
            return jsonify({'status': 'success',
                            'route': route_to_point(*coords, dest_lng, dest_lat, name)})
        except Exception as e:
            print('Route-to failed:', e)
            return _error(_explain(str(e)), 502)

    @app.route('/shelters')
    def shelters():
        try:
            south, west = float(request.args['south']), float(request.args['west'])
            north, east = float(request.args['north']), float(request.args['east'])
        except (KeyError, ValueError):
            return _error('Invalid map area.')
        if (north - south) > 1 or (east - west) > 1:
            return _error('Zoom in to load shelters.')
        try:
            return jsonify({'status': 'success', **fetch_shelters(south, west, north, east)})
        except Exception as e:
            print('Shelters failed:', e)
            return _error(str(e), 502)

    @app.route('/weather')
    def weather():
        try:
            lat = float(request.args['lat'])
            lng = float(request.args['lng'])
        except (KeyError, ValueError):
            return _error('Invalid location.')
        return jsonify({'status': 'success', **fetch_weather(lat, lng)})

    @app.route('/geocode')
    def geocode():
        text = (request.args.get('q') or '').strip()
        if len(text) < 3:
            return _error('Type at least 3 characters.')
        try:
            return jsonify({'status': 'success', 'results': geocode_address(text)})
        except Exception as e:
            print('Geocode failed:', e)
            return _error('Address search failed. ' + _explain(str(e)), 502)

    # Hospitals now come from the same database used for routing
    @app.route('/hospital-data')
    def hospital_data():
        try:
            return jsonify(fetch_all_hospitals())
        except Exception as e:
            return _error(f'Could not load hospitals: {e}', 500)

    @app.route('/add-flood-region', methods=['POST'])
    def add_flood_region_route():
        data = request.get_json(silent=True) or {}
        wkt = data.get('wkt', '')
        try:
            shape = shapely_wkt.loads(wkt)
        except (ShapelyError, TypeError, ValueError):
            return _error('The flood area shape could not be read.')
        if shape.geom_type != 'Polygon' or shape.is_empty:
            return _error('A flood area must be a single polygon.')
        if not shape.is_valid:
            return _error('The flood area crosses over itself. Please redraw it without crossing lines.')
        try:
            new_id = add_flood_region(wkt)
        except Exception as e:
            return _error(f'Could not save the flood area: {e}', 500)
        return jsonify({'status': 'success', 'id': new_id})

    @app.route('/get-flood-regions', methods=['GET'])
    def get_flood_regions_route():
        try:
            regions = fetch_flood_regions()
        except Exception as e:
            return _error(f'Could not load flood areas: {e}', 500)
        return jsonify([{'id': row[0], 'coordinates': row[1]} for row in regions])

    @app.route('/delete-flood-region', methods=['POST'])
    def delete_flood_region_route():
        data = request.get_json(silent=True) or {}
        region_id = data.get('id')
        if not isinstance(region_id, int):
            return _error('Invalid flood area id.')
        if delete_flood_region(region_id) == 0:
            return _error('That flood area no longer exists.', 404)
        return jsonify({'status': 'success', 'message': 'Flood region deleted successfully'})
