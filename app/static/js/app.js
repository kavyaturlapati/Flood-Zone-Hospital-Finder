// FloodZone Hospital Finder - front-end logic
'use strict';

const DEFAULT_LOCATION = { lat: 33.749, lng: -84.388, label: 'Downtown Atlanta (default)' };

let map;
let userMarker = null;
let routeLayer;          // holds the drawn routes, cleared on every new search
let floodLayer;          // holds saved flood areas
let drawnItems;          // holds polygons drawn but not yet saved
let currentLocation = null;
let activeRequests = 0;
let lastResults = null;      // latest search results (used by SOS)
let lastWeather = null;      // latest weather/alerts (used by SOS)
let selectedLine = null;     // highlighted alternative or shelter route
let shelterLayer;            // shelters & evacuation points
const shelterPoints = new Map();
let floodPolygons = [];       // outer rings of saved flood areas, as [lng, lat] points

// ------------------------------------------------------------------
// Small helpers
// ------------------------------------------------------------------

function showLoader(text) {
    activeRequests++;
    document.getElementById('loaderText').textContent = text || 'Working...';
    document.getElementById('loader').style.display = 'flex';
}

function hideLoader() {
    activeRequests = Math.max(0, activeRequests - 1);
    if (activeRequests === 0) document.getElementById('loader').style.display = 'none';
}

// Shows a message to the user instead of only logging to the console
function toast(message, type = 'info') {
    const box = document.createElement('div');
    box.className = `toast toast-${type}`;
    box.textContent = message;
    document.getElementById('toastContainer').appendChild(box);
    setTimeout(() => box.classList.add('hide'), 4500);
    setTimeout(() => box.remove(), 5000);
}

// fetch() wrapper: shows loader, parses JSON, turns server errors into readable messages
async function api(url, options = {}, loaderText) {
    showLoader(loaderText);
    try {
        const response = await fetch(url, options);
        let data = null;
        try { data = await response.json(); } catch (e) { /* not JSON */ }
        if (!response.ok) {
            throw new Error((data && data.message) || `Server error (${response.status})`);
        }
        return data;
    } finally {
        hideLoader();
    }
}

function postJSON(url, body, loaderText) {
    return api(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    }, loaderText);
}

// US customary units: miles, and feet for short distances (the API returns metres)
function formatDistance(metres) {
    if (metres == null || !isFinite(metres)) return '-';
    const miles = metres / 1609.344;
    if (miles >= 0.1) return `${miles.toFixed(miles < 10 ? 2 : 1)} mi`;
    return `${Math.round(metres * 3.28084)} ft`;
}

function formatDuration(seconds) {
    if (seconds == null || !isFinite(seconds)) return '-';
    const mins = Math.round(seconds / 60);
    if (mins < 1) return 'under 1 min';
    if (mins < 60) return `${mins} min`;
    return `${Math.floor(mins / 60)} h ${mins % 60} min`;
}

function setText(id, value) {
    document.getElementById(id).textContent = value;
}

// ------------------------------------------------------------------
// Map setup
// ------------------------------------------------------------------

const hospitalIcon = L.icon({
    iconUrl: '/static/assets/hospital.png',
    iconSize: [20, 20],
    iconAnchor: [10, 10],     // centre of the 20x20 icon (was [12, 41], which shifted every marker)
    popupAnchor: [0, -10],
});

function initMap() {
    map = L.map('map').setView([DEFAULT_LOCATION.lat, DEFAULT_LOCATION.lng], 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);

    floodLayer = L.featureGroup().addTo(map);
    routeLayer = L.featureGroup().addTo(map);
    drawnItems = new L.FeatureGroup().addTo(map);
    shelterLayer = L.featureGroup();

    map.addControl(new L.Control.Draw({
        draw: { polygon: { allowIntersection: false, showArea: true },
                polyline: false, rectangle: false, circle: false, marker: false, circlemarker: false },
        edit: { featureGroup: drawnItems },
    }));

    map.on(L.Draw.Event.CREATED, e => {
        drawnItems.addLayer(e.layer);
        document.getElementById('saveRegionButton').style.display = 'inline-block';
    });
    map.on(L.Draw.Event.DELETED, () => {
        if (drawnItems.getLayers().length === 0) {
            document.getElementById('saveRegionButton').style.display = 'none';
        }
    });

    // Right-click anywhere to use that point as the starting location
    map.on('contextmenu', e => {
        setLocation(e.latlng.lat, e.latlng.lng, 'Point chosen on map');
        findHospitals();
    });

    addLegend();
}

function addLegend() {
    const legend = L.control({ position: 'bottomleft' });
    legend.onAdd = () => {
        const div = L.DomUtil.create('div', 'map-legend');
        div.innerHTML = `
            <div><span class="legend-line line-blue"></span> Nearest route (no flood)</div>
            <div><span class="legend-line line-red"></span> Route blocked by flood</div>
            <div><span class="legend-line line-green"></span> Flood-safe route / detour</div>
            <div><span class="legend-line line-purple"></span> Selected alternative / shelter route</div>
            <div><span class="legend-box"></span> Flood area</div>
            <div><span class="legend-circle" style="background:#e65100"></span> Evacuation point</div>
            <div><span class="legend-circle" style="background:#6a1b9a"></span> Emergency shelter</div>
            <div><span class="legend-circle" style="background:#00897b"></span> Community centre (possible shelter)</div>`;
        return div;
    };
    legend.addTo(map);
}

async function loadHospitalMarkers() {
    try {
        const hospitals = await api('/hospital-data', {}, 'Loading hospitals...');
        hospitals.forEach(h => {
            const popup = document.createElement('div');
            popup.innerHTML = '<b></b><br><span></span><br><span></span>';
            popup.children[0].textContent = h.name;
            popup.children[2].textContent = h.address || '';
            popup.children[4].textContent = h.telephone || '';
            L.marker([h.lat, h.lng], { icon: hospitalIcon }).addTo(map).bindPopup(popup);
        });
    } catch (err) {
        toast(err.message, 'error');
    }
}

// ------------------------------------------------------------------
// Starting location (GPS, address search, right-click)
// ------------------------------------------------------------------

function setLocation(lat, lng, label) {
    currentLocation = { lat, lng };
    setText('currentLocationText', `Starting point: ${label} (${lat.toFixed(5)}, ${lng.toFixed(5)})`);
    if (userMarker) map.removeLayer(userMarker);
    userMarker = L.marker([lat, lng]).addTo(map).bindPopup('Starting point');
    map.setView([lat, lng], 13);
    document.getElementById('shelterInfo').style.display = 'none';
    loadWeather(lat, lng);
    preloadShelters(lat, lng);
    updateLocalFloodNotice();
}

// Single geolocation request (the old code asked 3 times and the
// search could finish before the map existed)
function locateUser() {
    return new Promise(resolve => {
        const useDefault = (reason) => {
            toast(`${reason} Using downtown Atlanta. You can search an address instead.`, 'info');
            setLocation(DEFAULT_LOCATION.lat, DEFAULT_LOCATION.lng, DEFAULT_LOCATION.label);
            resolve();
        };
        if (!navigator.geolocation) return useDefault('Location is not supported by this browser.');
        navigator.geolocation.getCurrentPosition(
            pos => {
                setLocation(pos.coords.latitude, pos.coords.longitude, 'Your location');
                resolve();
            },
            () => useDefault('Could not get your location.'),
            { timeout: 10000 }
        );
    });
}

function setupAddressSearch() {
    const input = document.getElementById('addressInput');
    const list = document.getElementById('addressResults');
    let timer = null;

    const hideList = () => { list.innerHTML = ''; list.style.display = 'none'; };

    const search = async () => {
        const q = input.value.trim();
        if (q.length < 3) return hideList();
        try {
            const data = await fetch(`/geocode?q=${encodeURIComponent(q)}`).then(r => r.json());
            list.innerHTML = '';
            if (data.status !== 'success') throw new Error(data.message);
            if (!data.results.length) {
                list.innerHTML = '<li class="no-result">No matching places found</li>';
            }
            data.results.forEach(place => {
                const li = document.createElement('li');
                li.textContent = place.label;
                li.addEventListener('mousedown', () => {
                    input.value = place.label;
                    hideList();
                    setLocation(place.lat, place.lng, place.label);
                    findHospitals();
                });
                list.appendChild(li);
            });
            list.style.display = 'block';
        } catch (err) {
            hideList();
            toast(err.message || 'Address search failed', 'error');
        }
    };

    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 400); });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { clearTimeout(timer); search(); } });
    input.addEventListener('blur', () => setTimeout(hideList, 150));
}

// ------------------------------------------------------------------
// Hospital search & display
// ------------------------------------------------------------------

async function findHospitals() {
    if (!currentLocation) return toast('Choose a starting point first.', 'error');
    try {
        const data = await postJSON('/search',
            { latitude: currentLocation.lat, longitude: currentLocation.lng },
            'Finding the nearest reachable hospital...');
        showResults(data);
    } catch (err) {
        toast(err.message, 'error');
    }
}

function drawRoute(encoded, style, popupText) {
    if (!encoded) return null;
    const line = L.polyline(decodePolyline(encoded), style).addTo(routeLayer);
    line.bindPopup(popupText);
    return line;
}

function fillColumn(suffix, h) {
    if (!h) {
        ['name', 'address', 'phone', 'distance', 'time', 'nav'].forEach(k => setText(k + suffix, '-'));
        return;
    }
    setText('name' + suffix, h.name || 'N/A');
    setText('address' + suffix, h.address || 'N/A');
    setText('distance' + suffix, formatDistance(h.distance));
    setText('time' + suffix, formatDuration(h.duration));

    const phoneCell = document.getElementById('phone' + suffix);
    phoneCell.textContent = '';
    if (h.telephone && /\d{3}/.test(h.telephone)) {
        const a = document.createElement('a');
        a.href = 'tel:' + h.telephone.replace(/[^0-9+]/g, '');
        a.className = 'small-button call-button';
        a.innerHTML = '<i class="fas fa-phone"></i> ';
        a.appendChild(document.createTextNode(h.telephone));
        phoneCell.appendChild(a);
    } else {
        phoneCell.textContent = h.telephone || 'N/A';
    }

    const navCell = document.getElementById('nav' + suffix);
    navCell.textContent = '';
    const g = document.createElement('a');
    g.href = `https://www.google.com/maps/dir/?api=1&origin=${currentLocation.lat},${currentLocation.lng}` +
             `&destination=${h.lat},${h.lng}&travelmode=driving`;
    g.target = '_blank';
    g.rel = 'noopener';
    g.className = 'small-button maps-button';
    g.innerHTML = '<i class="fas fa-external-link-alt"></i> Open in Google Maps';
    navCell.appendChild(g);
}

function fillDirections(id, hospital) {
    const list = document.querySelector(`#${id} ol`);
    list.innerHTML = '';
    if (!hospital || !hospital.steps || !hospital.steps.length) {
        list.innerHTML = '<li>No directions available.</li>';
        return;
    }
    hospital.steps.forEach(s => {
        const li = document.createElement('li');
        li.textContent = s.instruction;
        if (s.distance > 0) {
            const span = document.createElement('span');
            span.className = 'step-distance';
            span.textContent = ` (${formatDistance(s.distance)})`;
            li.appendChild(span);
        }
        list.appendChild(li);
    });
}

function showResults(data) {
    const without = data.withoutFlood;
    const withF = data.withFlood;

    lastResults = data;
    routeLayer.clearLayers();   // remove old routes instead of turning them all red
    selectedLine = null;
    document.getElementById('shelterInfo').style.display = 'none';

    const withoutLine = drawRoute(without.route_polyline,
        without.blocked ? { color: '#d32f2f', weight: 5, dashArray: '8 8' }
                        : { color: '#1565c0', weight: 5, dashArray: '8 8' },
        without.blocked ? `Route Blocked by flood: ${without.name}` : `Nearest route: ${without.name}`);

    let safeLine = null;
    if (withF) {
        safeLine = drawRoute(withF.route_polyline, { color: '#2e7d32', weight: 6 },
                             withF.rerouted ? `Detour around flood: ${withF.name}` : `Flood-safe route: ${withF.name}`);
    }

    const group = L.featureGroup([userMarker, withoutLine, safeLine].filter(Boolean));
    map.fitBounds(group.getBounds(), { padding: [40, 40] });

    fillColumn('WithoutFlood', without);
    fillColumn('WithFlood', withF);
    setText('statusWithoutFlood', without.status === 'flooded' ? 'Hospital inside flood area'
                                 : without.blocked ? 'Blocked by flood' : 'Accessible');
    setText('statusWithFlood', withF ? 'Accessible' : 'No safe route found');
    document.getElementById('statusWithoutFlood').className = without.blocked ? 'status-bad' : 'status-good';
    document.getElementById('statusWithFlood').className = withF ? 'status-good' : 'status-bad';

    if (withF && withF.rerouted) setText('statusWithFlood', 'Accessible (detour around flood)');

    // Flood impact summary
    const box = document.getElementById('floodImpactInfo');
    box.style.display = 'block';
    if (!withF) {
        box.className = 'impact-box impact-bad';
        box.textContent = `Flood impact: none of the ${data.hospitalsChecked} nearest hospitals can be reached ` +
                          'without driving through a flood area, even with a detour. Please call emergency services.';
    } else if (!without.blocked) {
        box.className = 'impact-box impact-none';
        box.textContent = data.floodZoneCount
            ? 'No flood impact: the nearest hospital route is clear of all flood areas.'
            : 'No flood areas are marked. Draw one on the map to test flood rerouting.';
    } else {
        const extra = `${formatDistance(Math.max(0, withF.distance - without.distance))} and about ` +
                      `${formatDuration(Math.max(0, withF.duration - without.duration))}`;
        const sameHospital = withF.name === without.name;
        box.className = 'impact-box impact-bad';
        if (without.status === 'flooded') {
            box.textContent = `Flood impact detected: ${without.name} is inside a flood area, so it cannot be used. ` +
                              `The nearest safe hospital is ${withF.name}` +
                              (withF.rerouted ? ' (via a detour around the flood)' : '') +
                              `, adding ${extra} of travel.`;
        } else if (sameHospital && withF.rerouted) {
            box.textContent = `Flood impact detected: the direct route to ${withF.name} is flooded. ` +
                              `You were rerouted around the flood to the same hospital. The detour adds ${extra} of travel.`;
        } else if (withF.rerouted) {
            box.textContent = `Flood impact detected: the route to ${without.name} is flooded. The quickest safe option is ` +
                              `a detour around the flood to ${withF.name}, adding ${extra} of travel.`;
        } else {
            box.textContent = `Flood impact detected: the nearest hospital is cut off, so you are redirected to ` +
                              `${withF.name}. This adds ${extra} of travel.`;
        }
    }

    renderAlternatives(data.alternatives || []);

    if (data.startInFlood) {
        box.textContent = 'WARNING: your starting point is inside a flood area. Move to higher ground first. ' +
            (box.className.includes('impact-none')
                ? `Once you are out of the water, the route to ${withF ? withF.name : without.name} is clear of other flood areas.`
                : box.textContent);
        box.className = 'impact-box impact-bad';
        toast('Your starting point is inside a flood area.', 'error');
    }

    document.getElementById('directionsSection').style.display = 'block';
    fillDirections('directionsWithoutFlood', without);
    fillDirections('directionsWithFlood', withF);
}

// ------------------------------------------------------------------
// Feature: Top 3 alternative hospitals
// ------------------------------------------------------------------

const STATUS_LABELS = {
    clear: { text: 'Clear route', cls: 'badge-clear', icon: 'fa-check-circle' },
    detour: { text: 'Detour around flood', cls: 'badge-detour', icon: 'fa-random' },
    blocked: { text: 'Blocked by flood', cls: 'badge-blocked', icon: 'fa-ban' },
    flooded: { text: 'Hospital in flood area', cls: 'badge-blocked', icon: 'fa-water' },
};

function highlightRoute(encoded, popupText) {
    if (selectedLine) routeLayer.removeLayer(selectedLine);
    selectedLine = drawRoute(encoded, { color: '#7b1fa2', weight: 7, opacity: 0.85 }, popupText);
    if (selectedLine) {
        selectedLine.bringToFront();
        map.fitBounds(L.featureGroup([selectedLine, userMarker]).getBounds(), { padding: [40, 40] });
        selectedLine.openPopup();
    }
}

function mapsLink(lat, lng) {
    return `https://www.google.com/maps/dir/?api=1&origin=${currentLocation.lat},${currentLocation.lng}` +
           `&destination=${lat},${lng}&travelmode=driving`;
}

function renderAlternatives(alternatives) {
    const section = document.getElementById('alternativesSection');
    const list = document.getElementById('alternativesList');
    list.innerHTML = '';
    if (!alternatives.length) { section.style.display = 'none'; return; }
    section.style.display = 'block';

    alternatives.forEach((h, i) => {
        const st = STATUS_LABELS[h.status] || STATUS_LABELS.clear;
        const card = document.createElement('div');
        card.className = 'alt-card' + (h.status === 'blocked' ? ' alt-blocked' : '');
        card.innerHTML = `
            <div class="alt-rank">${i + 1}</div>
            <div class="alt-body">
                <div class="alt-name"></div>
                <div class="alt-address"></div>
                <div class="alt-metrics">
                    <span><i class="far fa-clock"></i> ${formatDuration(h.duration)}</span>
                    <span><i class="fas fa-road"></i> ${formatDistance(h.distance)}</span>
                </div>
                <span class="badge ${st.cls}"><i class="fas ${st.icon}"></i> ${st.text}</span>
                <div class="alt-actions"></div>
            </div>`;
        card.querySelector('.alt-name').textContent = h.name;
        card.querySelector('.alt-address').textContent = h.address || '';

        const actions = card.querySelector('.alt-actions');
        const show = document.createElement('button');
        show.className = 'small-button route-button';
        show.innerHTML = '<i class="fas fa-map"></i> Show route';
        show.addEventListener('click', () => {
            document.querySelectorAll('.alt-card').forEach(c => c.classList.remove('alt-selected'));
            card.classList.add('alt-selected');
            highlightRoute(h.route_polyline, `#${i + 1}: ${h.name} (${formatDuration(h.duration)})`);
        });
        actions.appendChild(show);

        if (h.telephone && /\d{3}/.test(h.telephone)) {
            const call = document.createElement('a');
            call.className = 'small-button call-button';
            call.href = 'tel:' + h.telephone.replace(/[^0-9+]/g, '');
            call.innerHTML = '<i class="fas fa-phone"></i> Call';
            actions.appendChild(call);
        }
        const nav = document.createElement('a');
        nav.className = 'small-button maps-button';
        nav.href = mapsLink(h.lat, h.lng);
        nav.target = '_blank';
        nav.rel = 'noopener';
        nav.innerHTML = '<i class="fas fa-external-link-alt"></i> Google Maps';
        actions.appendChild(nav);

        list.appendChild(card);
    });
}

// ------------------------------------------------------------------
// Feature: Shelters & evacuation points (live from OpenStreetMap)
// ------------------------------------------------------------------

const SHELTER_TYPES = {
    evacuation: { label: 'Evacuation point', color: '#e65100' },
    shelter: { label: 'Emergency shelter', color: '#6a1b9a' },
    community: { label: 'Community centre (possible shelter)', color: '#00897b' },
};

const loadedShelterAreas = [];   // map areas already loaded (no need to ask again)
let shelterRequest = null;       // the request in progress, so we never send two at once
let shelterPauseUntil = 0;       // after a failure, don't retry automatically for a minute

function addShelterMarker(p) {
    if (shelterPoints.has(p.id)) return;
    const info = SHELTER_TYPES[p.type] || SHELTER_TYPES.community;
    const point = { lat: p.lat, lng: p.lng, name: p.name || info.label, type: p.type };
    shelterPoints.set(p.id, point);

    const marker = L.circleMarker([p.lat, p.lng], {
        radius: 7, color: 'white', weight: 2, fillColor: info.color, fillOpacity: 0.95,
    });
    const popup = document.createElement('div');
    popup.innerHTML = '<b></b><br><small></small><br>';
    popup.querySelector('b').textContent = point.name;
    popup.querySelector('small').textContent = info.label + (p.street ? ` - ${p.street}` : '');
    const btn = document.createElement('button');
    btn.className = 'popup-route-btn';
    btn.innerHTML = '<i class="fas fa-route"></i> Flood-safe route here';
    btn.addEventListener('click', () => { map.closePopup(); routeToShelter(point); });
    popup.appendChild(btn);
    marker.bindPopup(popup).addTo(shelterLayer);
}

function shelterCountText() {
    return `${shelterPoints.size} shelters / evacuation points loaded.`;
}

// Loads shelters for an area. Areas already loaded are skipped, and the
// server remembers results for an hour, so this is only slow the first time.
async function loadShelters(bounds, quiet = false, automatic = false) {
    const status = document.getElementById('shelterStatus');
    bounds = bounds || map.getBounds();
    if (loadedShelterAreas.some(a => a.contains(bounds))) {
        if (!quiet) status.textContent = shelterCountText();
        return;
    }
    if ((quiet || automatic) && Date.now() < shelterPauseUntil) return;   // servers were busy a moment ago
    if (!quiet && map.getZoom() < 11) {
        status.textContent = 'Zoom in to load shelters.';
        return;
    }
    if (shelterRequest) {                         // already loading (e.g. background preload)
        if (!quiet) status.textContent = 'Loading shelters...';
        await shelterRequest;
        if (!loadedShelterAreas.some(a => a.contains(bounds))) return loadShelters(bounds, quiet);
        if (!quiet) status.textContent = shelterCountText();
        return;
    }

    const params = new URLSearchParams({
        south: bounds.getSouth(), west: bounds.getWest(),
        north: bounds.getNorth(), east: bounds.getEast(),
    });
    if (!quiet) status.textContent = 'Loading shelters (the free map server can take 10-20 seconds the first time)...';

    shelterRequest = (async () => {
        try {
            const r = await fetch('/shelters?' + params);
            const data = await r.json();
            if (data.status !== 'success') throw new Error(data.message);
            data.points.forEach(addShelterMarker);
            const b = data.bounds;
            loadedShelterAreas.push(L.latLngBounds([b.south, b.west], [b.north, b.east]));
            if (document.getElementById('shelterToggle').checked) status.textContent = shelterCountText();
        } catch (err) {
            shelterPauseUntil = Date.now() + 60000;
            if (!quiet) {
                status.textContent = 'Shelter servers busy. Untick and tick the box to try again.';
                toast('Could not load shelters: ' + err.message, 'error');
            }
        } finally {
            shelterRequest = null;
        }
    })();
    return shelterRequest;
}

// Start loading shelters around the starting point in the background,
// so the layer is ready by the time the user ticks the box
function preloadShelters(lat, lng) {
    const area = L.latLng(lat, lng).toBounds(8000);   // 8 km square around the point
    loadShelters(area, true);
}

function distanceBetween(a, b) {
    return map.distance([a.lat, a.lng], [b.lat, b.lng]);
}

async function routeToShelter(point, quiet = false) {
    if (!currentLocation) return toast('Choose a starting point first.', 'error');
    try {
        const data = await postJSON('/route-to', {
            latitude: currentLocation.lat, longitude: currentLocation.lng,
            destLatitude: point.lat, destLongitude: point.lng, name: point.name,
        }, 'Finding a flood-safe route to the shelter...');
        const r = data.route;
        if (quiet && r.status === 'flooded') return r.status;   // caller will try the next shelter
        highlightRoute(r.route_polyline, `Shelter: ${point.name}`);
        const info = document.getElementById('shelterInfo');
        info.style.display = 'block';
        const statusText = r.status === 'flooded' ? 'WARNING: this shelter is inside a flood area. Choose another one.'
                         : r.status === 'blocked' ? 'WARNING: this route passes through a flood area.'
                         : r.status === 'detour' ? 'Rerouted around the flood.' : 'Route is clear of flooding.';
        info.className = 'impact-box ' + (r.safe === false || r.blocked ? 'impact-bad' : 'impact-shelter');
        info.innerHTML = '';
        info.appendChild(document.createTextNode(
            `Shelter: ${point.name} (${SHELTER_TYPES[point.type].label}) - ${formatDistance(r.distance)}, ` +
            `about ${formatDuration(r.duration)}. ${statusText} `));
        const a = document.createElement('a');
        a.href = mapsLink(point.lat, point.lng);
        a.target = '_blank';
        a.rel = 'noopener';
        a.className = 'small-button maps-button';
        a.innerHTML = '<i class="fas fa-external-link-alt"></i> Google Maps';
        info.appendChild(a);
        return r.status;
    } catch (err) {
        toast(err.message, 'error');
        return 'error';
    }
}

async function routeToNearestShelter() {
    if (!currentLocation) return toast('Choose a starting point first.', 'error');
    const toggle = document.getElementById('shelterToggle');
    if (!toggle.checked) {
        toggle.checked = true;
        shelterLayer.addTo(map);
    }
    if (map.getZoom() < 11) map.setView([currentLocation.lat, currentLocation.lng], 13);
    if (!shelterPoints.size) await loadShelters(L.latLng(currentLocation.lat, currentLocation.lng).toBounds(8000));
    if (!shelterPoints.size) return toast('No shelters found in this area. Try zooming out a little.', 'info');

    // prefer real shelters / evacuation points over community centres
    const all = [...shelterPoints.values()];
    const preferred = all.filter(p => p.type !== 'community');
    const pool = preferred.length ? preferred : all;
    // try the closest shelters in order, skipping any that are inside a flood area
    const ordered = pool.slice().sort((a, b) =>
        distanceBetween(currentLocation, a) - distanceBetween(currentLocation, b)).slice(0, 4);
    for (const shelter of ordered) {
        const status = await routeToShelter(shelter, true);
        if (status !== 'flooded') return;
        toast(`${shelter.name} is inside a flood area - trying the next shelter.`, 'info');
    }
    toast('The nearest shelters are all inside flood areas. Pick one further away on the map.', 'error');
}

function setupShelters() {
    const toggle = document.getElementById('shelterToggle');
    toggle.addEventListener('change', () => {
        if (toggle.checked) {
            shelterLayer.addTo(map);
            loadShelters();
        } else {
            map.removeLayer(shelterLayer);
            document.getElementById('shelterStatus').textContent = '';
        }
    });
    let timer = null;
    map.on('moveend', () => {
        if (!toggle.checked) return;
        clearTimeout(timer);
        timer = setTimeout(() => loadShelters(null, false, true), 800);
    });
    document.getElementById('nearestShelterButton').addEventListener('click', routeToNearestShelter);
}

// ------------------------------------------------------------------
// Feature: Live weather & official flood alerts
// ------------------------------------------------------------------

async function loadWeather(lat, lng) {
    const banner = document.getElementById('weatherBanner');
    try {
        const r = await fetch(`/weather?lat=${lat}&lng=${lng}`);
        const data = await r.json();
        if (data.status !== 'success') throw new Error(data.message);
        lastWeather = data;
        renderWeather(data);
    } catch (err) {
        lastWeather = null;
        banner.innerHTML = '';
        banner.className = 'weather-banner';
        banner.style.display = 'none';
        updateLocalFloodNotice();
    }
}

function renderWeather(data) {
    const banner = document.getElementById('weatherBanner');
    banner.innerHTML = '';
    banner.className = 'weather-banner';
    const alerts = data.alerts || [];
    const flood = alerts.filter(a => a.isFlood);

    // Official alerts row: green = none, yellow = other alerts, red = flood alert
    let level = 'row-ok';
    if (flood.length) level = 'row-flood';
    else if (alerts.length) level = 'row-warn';

    const row = document.createElement('div');
    row.id = 'officialAlertRow';
    row.className = 'banner-row ' + level;

    const text = document.createElement('div');
    text.className = 'banner-text';
    if (alerts.length) {
        const top = alerts[0];
        text.innerHTML = `<i class="fas ${top.isFlood ? 'fa-water' : 'fa-exclamation-circle'}"></i> <b>Official alert:</b> `;
        const b = document.createElement('b');
        b.textContent = top.event + (alerts.length > 1 ? ` (+${alerts.length - 1} more)` : '');
        text.appendChild(b);
        text.appendChild(document.createTextNode(' - ' + top.headline));
    } else if (data.alertsAvailable) {
        text.innerHTML = '<i class="fas fa-check-circle"></i> <b>Official alerts:</b> none active for this location (US National Weather Service).';
    } else {
        row.className = 'banner-row row-info';
        text.innerHTML = '<i class="fas fa-info-circle"></i> Official alerts are only available for US locations.';
    }
    row.appendChild(text);

    if (data.current) {
        const c = data.current;
        const cur = document.createElement('div');
        cur.className = 'weather-current';
        cur.textContent = `${c.description}, ${Math.round(c.temperature)}°F, ` +
                          `rain ${(c.precipitation ?? 0).toFixed(2)} in, wind ${Math.round(c.wind)} mph`;
        row.appendChild(cur);
    }

    if (alerts.length > 1) {
        const details = document.createElement('details');
        details.className = 'weather-details';
        details.innerHTML = '<summary>Show all alerts</summary>';
        const ul = document.createElement('ul');
        alerts.forEach(a => {
            const li = document.createElement('li');
            li.textContent = `${a.event} (${a.severity}) - ${a.headline}`;
            ul.appendChild(li);
        });
        details.appendChild(ul);
        row.appendChild(details);
    }
    banner.appendChild(row);
    banner.style.display = 'flex';
    updateLocalFloodNotice();
}

// ------------------------------------------------------------------
// Local flood warning: based on the flood areas marked in this app
// (official alerts only cover floods reported by the weather service)
// ------------------------------------------------------------------

function pointInRing(lng, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i], [xj, yj] = ring[j];
        if ((yi > lat) !== (yj > lat) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

function localFloodStatus() {
    if (!currentLocation || !floodPolygons.length) return { inside: false, nearby: 0, nearest: null };
    const here = L.latLng(currentLocation.lat, currentLocation.lng);
    let inside = false, nearby = 0, nearest = null;
    floodPolygons.forEach(ring => {
        if (pointInRing(here.lng, here.lat, ring)) { inside = true; return; }
        const d = Math.min(...ring.map(([lng, lat]) => here.distanceTo([lat, lng])));
        if (nearest === null || d < nearest) nearest = d;
        if (d <= 1609) nearby++;            // within 1 mile
    });
    return { inside, nearby, nearest };
}

function updateLocalFloodNotice() {
    const banner = document.getElementById('weatherBanner');
    const old = document.getElementById('localFloodNotice');
    if (old) old.remove();

    const st = localFloodStatus();
    if (!st.inside && !st.nearby) {
        if (!banner.children.length) banner.style.display = 'none';
        return;
    }

    // Local flood row: red = inside a flood area, yellow = flood area within 1 mile
    const row = document.createElement('div');
    row.id = 'localFloodNotice';
    row.className = 'banner-row ' + (st.inside ? 'row-flood' : 'row-warn');
    const text = document.createElement('div');
    text.className = 'banner-text';
    text.innerHTML = '<i class="fas fa-water"></i> <b>Local flood warning:</b> ';
    text.appendChild(document.createTextNode(st.inside
        ? 'your starting point is inside a marked flood area. Move to higher ground.'
        : `${st.nearby} marked flood area${st.nearby > 1 ? 's' : ''} within 1 mile (nearest ${formatDistance(st.nearest)} away).`));
    row.appendChild(text);

    banner.className = 'weather-banner';
    banner.prepend(row);
    banner.style.display = 'flex';
}

// ------------------------------------------------------------------
// Feature: Emergency SOS (free - uses the phone's own apps)
// ------------------------------------------------------------------

function buildSosMessage() {
    const loc = currentLocation;
    const lines = ['EMERGENCY SOS - I need help.'];
    lines.push(`My location: https://maps.google.com/?q=${loc.lat.toFixed(6)},${loc.lng.toFixed(6)}`);

    const best = lastResults && (lastResults.withFlood || lastResults.withoutFlood);
    if (best) {
        lines.push('');
        lines.push(`Nearest reachable hospital: ${best.name}`);
        if (best.address) lines.push(`Address: ${best.address}`);
        if (best.telephone && /\d{3}/.test(best.telephone)) lines.push(`Phone: ${best.telephone}`);
        lines.push(`Travel: ${formatDistance(best.distance)}, about ${formatDuration(best.duration)}` +
                   (best.rerouted ? ' (detour around flooding)' : ''));
        lines.push(`Route: ${mapsLink(best.lat, best.lng)}`);
        if (!lastResults.withFlood) lines.push('WARNING: all nearby hospital routes are flooded.');
    }
    const local = localFloodStatus();
    if (local.inside) {
        lines.push('');
        lines.push('I am inside a flooded area.');
    }
    if (lastWeather && lastWeather.alerts && lastWeather.alerts.length) {
        lines.push('');
        lines.push(`Active alert: ${lastWeather.alerts[0].event}`);
    }
    lines.push('');
    lines.push('Sent from FloodZone Hospital Finder');
    return lines.join('\n');
}

function updateSosLinks() {
    const text = document.getElementById('sosMessage').value;
    const enc = encodeURIComponent(text);
    document.getElementById('sosSms').href = `sms:?&body=${enc}`;
    document.getElementById('sosWhatsapp').href = `https://wa.me/?text=${enc}`;
    document.getElementById('sosEmail').href =
        `mailto:?subject=${encodeURIComponent('EMERGENCY SOS - need help')}&body=${enc}`;
}

function setupSos() {
    const modal = document.getElementById('sosModal');
    const box = document.getElementById('sosMessage');
    document.getElementById('sosButton').addEventListener('click', () => {
        if (!currentLocation) return toast('Choose a starting point first.', 'error');
        box.value = buildSosMessage();
        updateSosLinks();
        modal.style.display = 'flex';
    });
    box.addEventListener('input', updateSosLinks);
    document.getElementById('sosClose').addEventListener('click', () => { modal.style.display = 'none'; });
    modal.addEventListener('click', e => { if (e.target === modal) modal.style.display = 'none'; });
    document.getElementById('sosCopy').addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(box.value);
            toast('SOS message copied. Paste it into any app.', 'success');
        } catch (e) {
            box.select();
            document.execCommand('copy');
            toast('SOS message copied.', 'success');
        }
    });
}

// ------------------------------------------------------------------
// Flood areas
// ------------------------------------------------------------------

async function loadFloodRegions() {
    floodLayer.clearLayers();
    floodPolygons = [];
    try {
        const regions = await api('/get-flood-regions', {}, 'Loading flood areas...');
        regions.forEach(region => {
            const geo = JSON.parse(region.coordinates);
            if (geo.type === 'Polygon') floodPolygons.push(geo.coordinates[0]);
            const layer = L.geoJSON(geo, {
                style: { color: '#007FFF', weight: 2, opacity: 0.7, fillOpacity: 0.35 },
            });
            const btn = document.createElement('button');
            btn.className = 'remove-flood-btn';
            btn.innerHTML = '<i class="fas fa-trash-alt"></i> Remove Flood';
            btn.addEventListener('click', () => removeFloodRegion(region.id));
            layer.bindPopup(btn);
            floodLayer.addLayer(layer);
        });
    } catch (err) {
        toast(err.message, 'error');
    }
    updateLocalFloodNotice();
}

async function saveFloodRegions() {
    const layers = drawnItems.getLayers();
    if (!layers.length) return toast('Draw a flood area first.', 'error');

    let saved = 0;
    for (const layer of layers) {
        const ring = layer.toGeoJSON().geometry.coordinates[0];
        const wkt = `POLYGON((${ring.map(c => c.join(' ')).join(', ')}))`;
        try {
            await postJSON('/add-flood-region', { wkt }, 'Saving flood area...');
            saved++;
        } catch (err) {
            toast(err.message, 'error');
        }
    }
    drawnItems.clearLayers();
    document.getElementById('saveRegionButton').style.display = 'none';
    if (saved) {
        toast(`${saved} flood area${saved > 1 ? 's' : ''} saved.`, 'success');
        await loadFloodRegions();
        await findHospitals();
    }
}

async function removeFloodRegion(id) {
    map.closePopup();
    try {
        await postJSON('/delete-flood-region', { id }, 'Removing flood area...');
        toast('Flood area removed.', 'success');
        await loadFloodRegions();   // now returns a promise, so .then/await works
        await findHospitals();
    } catch (err) {
        toast(err.message, 'error');
    }
}

// ------------------------------------------------------------------
// Google encoded-polyline decoder
// ------------------------------------------------------------------

function decodePolyline(encoded) {
    const points = [];
    let index = 0, lat = 0, lng = 0;
    while (index < encoded.length) {
        let b, shift = 0, result = 0;
        do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        lat += (result & 1) ? ~(result >> 1) : (result >> 1);
        shift = 0; result = 0;
        do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        lng += (result & 1) ? ~(result >> 1) : (result >> 1);
        points.push([lat / 1e5, lng / 1e5]);
    }
    return points;
}

// ------------------------------------------------------------------
// Start-up: everything runs in order, after the map exists
// ------------------------------------------------------------------

document.addEventListener('DOMContentLoaded', async () => {
    initMap();
    setupAddressSearch();
    setupShelters();
    setupSos();

    document.getElementById('searchButton').addEventListener('click', findHospitals);
    document.getElementById('saveRegionButton').addEventListener('click', saveFloodRegions);
    document.getElementById('setCurrentLocationButton').addEventListener('click', async () => {
        await locateUser();
        findHospitals();
    });

    loadHospitalMarkers();
    await loadFloodRegions();
    await locateUser();
    findHospitals();
});
