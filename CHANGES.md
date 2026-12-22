# FloodZone Hospital Finder – Improvements Made

This document lists the changes made to the base project, for use in the project report.

## Part 1 – Bug fixes in the existing system

| # | Problem in the base project | Fix |
|---|---|---|
| 1 | Removing a flood zone threw a JavaScript error (`loadFloodRegions().then` on a function that returned nothing), so results were never refreshed. | `loadFloodRegions()` is now asynchronous and returns a promise; after a delete, flood zones reload and the hospital search runs again automatically. |
| 2 | With no flood zones in the database, the server returned `distance = Infinity`, which is not valid JSON, so the browser could not read the response. | When no flood zones exist, the normal nearest-hospital result is returned with real distance and time values. |
| 3 | If every route was blocked, the server returned nothing and the page crashed silently. | The server returns a clear "no safe route" result, and the page shows a warning to call emergency services. |
| 4 | The flood search fetched 5 hospitals but advanced by only 3 (`offset += 3`), re-checking hospitals, and could loop through the whole database, exceeding the free API limit (about 40 requests per minute). | The search advances in batches of 5 and stops after a configurable maximum (10 hospitals). Routes are calculated once and shared between the "with flood" and "without flood" answers, halving API usage. |
| 5 | One failed route crashed the whole "without flood" search with a server error. | Every route call is wrapped in error handling; a failed hospital is skipped and the rest are still compared. |
| 6 | The browser location was requested 3 times on page load, so the first search could finish before the map existed and its route was never drawn. | A single, ordered start-up sequence: create map, then load flood zones, then get location, then search. |
| 7 | Old routes stayed on the map and were all turned red with the label "Route Blocked", even when they were not blocked. | Old routes are removed before each new search. Each route has its own colour and a legend explains them. |
| 8 | Hospital icons were drawn away from their real position (anchor `[12, 41]` on a 20×20 icon). | Anchor corrected to the icon centre `[10, 10]`. |
| 9 | Errors were only printed to the developer console; the user saw nothing. | On-screen notifications for every success and failure. Self-crossing (invalid) flood polygons are blocked while drawing and rejected by the server with a clear message. |
| 10 | Distances showed raw values such as "4523.7 meters" and the impact message could show "NaN". | Distances shown in US units (miles, and feet for short distances), plus a plain-language flood impact summary. |
| 11 | Database password and API key were hard-coded in several files (the key appeared twice). | All settings moved to one place (`config.py`), with environment-variable support. |
| 12 | Map markers came from a CSV file while routing used the database, so the two could disagree. The CSV path was hard-coded to the original author's computer. | Markers now load from the same database used for routing. |
| 13 | Unused libraries (HERE Maps, Leaflet Routing Machine) were loaded and Leaflet was loaded twice, slowing the page. | Unused and duplicate libraries removed. |
| 14 | The database script required pgRouting and the original author's user account, and the tables could not auto-number new flood zones, so saving failed on a new machine. | New `setup_database.sql`: clean tables with auto-numbered IDs and all hospital data. |

## Part 2 – New features

0. **Real flood rerouting (main feature).** The base system only *checked* whether a route crossed a flood area, then jumped to another hospital. Now, when the normal route is flooded, the system sends the flood polygons to OpenRouteService (`avoid_polygons` option) and receives a **detour that goes around the water**. The shortest flood-safe option wins. That can be the same hospital via a detour, or a different hospital if that is closer. Every detour is checked again against the flood areas with Shapely before it is shown. Only flood zones near the trip are sent and overlapping zones are merged, which keeps requests small. If a detour is impossible (for example, the hospital itself is inside the flood), the next hospitals are tried, up to the limit in `config.py`.
1. **Address search.** Users can type any address or place name (for example "Piedmont Park, Atlanta") and pick it from suggestions, using the OpenRouteService geocoding API. The app no longer depends only on GPS. Users can also **right-click the map** to start from any point.
2. **Distance in miles and estimated travel time** for both the normal and the flood-safe route, plus the **extra distance and extra time caused by flooding**.
3. **Turn-by-turn directions** for both routes, in collapsible panels.
4. **Call and navigation buttons.** One click calls the hospital (on phones), and **Open in Google Maps** opens live navigation to the selected hospital.
5. **Clearer results.** A side-by-side table (Without Flood vs With Flood) with a route status row, a map legend, and automatic zoom to fit the routes.

## Part 3 – Emergency response features

6. **Top 3 alternative hospitals.** Instead of a single answer, the three best hospitals are ranked by travel time. Each card shows the time, the distance and a flood status badge (*Clear route*, *Detour around flood* or *Blocked by flood*), with buttons to show that route on the map, call the hospital, or open it in Google Maps. Reachable hospitals are always ranked above blocked ones. No extra API calls are needed, because the routes are already calculated during the main search.
7. **Shelters and evacuation points layer.** A toggle shows emergency shelters, evacuation assembly points and community centres (possible shelters), loaded live from OpenStreetMap (Overpass API) for the visible map area. Each point is colour-coded. Users can get a **flood-safe route to any shelter**, or press **Route to nearest shelter**. That route uses the same detour-around-flood logic as the hospitals (new `/route-to` endpoint).
8. **Live weather and official flood alerts.** A banner shows active alerts for the starting point from the **US National Weather Service** (official, free, no key). Flood alerts are listed first, and the banner turns red for a flood alert, yellow for other alerts and green for no alerts. Current conditions (weather, temperature, rainfall and wind, in °F, inches and mph) come from **Open-Meteo**. Both are fetched by the server (new `/weather` endpoint) and update whenever the starting point changes.
9. **Emergency SOS.** A pulsing SOS button builds an emergency message with the user's location (Google Maps link), the best flood-safe hospital with its address, phone, travel time and route link, and any active flood alert. The user can edit the message and send it through **Messages (SMS), WhatsApp or Email** in one click, copy it, or **call 911**. It uses the device's own apps, so it is free and needs no accounts or paid SMS service.

## Part 4 – Safety checks found during testing

10. **Hospitals inside a flood area are never recommended.** During testing, a hospital standing inside a drawn flood area was still offered as "safe", because the routing service stopped the detour at the edge of the water. Now any hospital or shelter inside (or within about 30 m of) a flood area is marked **"Hospital in flood area"** and excluded. A detour is also only accepted if it actually ends within 250 m of the destination.
11. **Starting point inside a flood area.** If the user is already standing in a flood area, the system warns them to move to higher ground and still finds routes out of it. Before this, every route counted as blocked.
12. **Nearest shelter skips flooded shelters** and automatically tries the next closest one.

13. **Route memory (caching).** Routes and address searches are remembered for 10 minutes, so repeating a search sends no new requests to OpenRouteService. In testing, a repeated search went from 6 API calls to 0. This protects the free API quota, which matters because sending too many requests can get you temporarily blocked.
15. **Faster shelters layer.** Shelter data now loads through the app's own server (new `/shelters` endpoint). The server asks both public OpenStreetMap servers at the same time, uses whichever answers first, and remembers each area for an hour. Shelters around the starting point are preloaded in the background, and areas already loaded are never requested again. In testing, a repeated area loaded in 0.03 seconds instead of several seconds.
16. **Local flood warning in the alert banner.** Official alerts only include floods reported by the US National Weather Service, so the banner used to say "no alerts" even when the user stood inside a flood area marked in the app. The banner now shows both, as two separately coloured rows: a **local flood warning** (red if the starting point is inside a marked flood area, yellow if a flood area is within 1 mile, with its distance) and the **official alerts** (green when none are active, yellow for other weather alerts, red for flood alerts). The local warning updates whenever the starting point changes or flood areas are added or removed, and the SOS message mentions it.
17. **Staying within the free API limits.** The app paces its own requests to stay under 30 route requests per minute. When OpenRouteService replies "too many requests", the app stops at once and asks the user to wait about a minute, instead of retrying again and again, which used to make things worse. The shelter layer now uses four public map servers at once with a lighter query, and pauses automatic retries for a minute after the servers are busy.
14. **Clear error messages.** Connection problems, rejected API keys and rate limits now show a plain explanation of what to do, instead of a raw technical error.

## Files changed

- `config.py` – all settings in one place
- `app/db.py` – rewritten routing and database logic
- `app/routes.py` – new `/search`, `/geocode`, `/route-to` and `/weather` endpoints, input validation, error responses
- `app/templates/index.html` – new layout (search box, weather banner, shelter controls, top 3 cards, extra table rows, directions, SOS window)
- `app/static/js/app.js` – rewritten front-end logic
- `app/static/css/style.css` – styles for the new elements
- `setup_database.sql`, `requirements.txt` – new setup files
