# FloodZone Hospital Finder

A web app that finds the nearest hospital you can actually reach during a flood. Draw flood areas on the map, and the app plans a driving route **around the water**, or picks a different hospital if that one is closer by a flood-safe road.

**Stack:** Python · Flask · PostgreSQL/PostGIS · Shapely · OpenRouteService · Leaflet · JavaScript

This project builds on an existing base project. [`CHANGES.md`](CHANGES.md) lists every fix and feature added to it.

> **Not for real emergencies.** This is a student project, and its flood areas are entered by hand. In an emergency, call 911 and follow official instructions.

## Features

- **Flood-safe routing:** compares the nearest hospital without flooding and with flooding, side by side, with the extra distance and time the flood causes.
- **Top 3 hospitals:** ranked by travel time and labelled as clear, detour or blocked.
- **Draw flood areas:** add or remove flood polygons on the map, and results update.
- **Address search:** type an address, use your location, or right-click the map.
- **Turn-by-turn directions**, with one-click calling and Google Maps links.
- **Shelters and evacuation points:** loaded from OpenStreetMap, with flood-safe routes to them.
- **Weather and flood alerts:** US National Weather Service alerts and current conditions from Open-Meteo.
- **Emergency SOS:** builds a message with your location and best hospital, to send by SMS, WhatsApp or email.

## How it works

1. PostGIS finds the 5 hospitals closest to the starting point.
2. OpenRouteService calculates a normal driving route to each one.
3. Shapely checks whether each route crosses a flood area.
4. For a flooded route, the flood polygons are sent back to OpenRouteService as areas to avoid, which returns a detour.
5. The detour is checked again. It must stay out of the flood and end within 250 m of the hospital.
6. The shortest flood-safe route wins. If none of the 5 can be reached, the next 5 are tried.

### Safety rules

| Situation | What the app does |
|---|---|
| Hospital is inside, or within about 30 m of, a flood area | Marks it as flooded and never recommends it |
| You are starting inside a flood area | Warns you to move to higher ground and still looks for a way out |
| No safe route is found | Says so clearly and tells you to call emergency services |

### Staying within the free API limits

Routes are remembered for 10 minutes and requests are capped at 30 per minute. If OpenRouteService reports too many requests, the app stops and asks you to wait instead of retrying.

## Data

`setup_database.sql` creates two tables and loads **221 hospitals in Georgia, USA**, plus 3 sample flood areas.

## Project structure

```
Flood-Zone-Hospital-Finder/
├── main.py                  # starts the app
├── config.py                # settings, read from environment variables
├── setup_database.sql       # tables, hospitals and sample flood areas
├── requirements.txt
├── CHANGES.md               # fixes and features added to the base project
└── app/
    ├── routes.py            # web endpoints and input checks
    ├── db.py                # database, routing, weather and shelter logic
    ├── templates/index.html
    └── static/              # map logic (app.js), styles and icons
```

## Quickstart (macOS)

You need:

- Python 3.12 or 3.13
- PostgreSQL with PostGIS ([Postgres.app](https://postgresapp.com/) includes both)
- A free [OpenRouteService](https://openrouteservice.org/) API key

**1. Set up the database**

```bash
createdb ms_project
psql -d ms_project -f setup_database.sql
```

With Postgres.app, `createdb` and `psql` are in `/Applications/Postgres.app/Contents/Versions/latest/bin/`. Running the script again resets both tables, including any flood areas you saved.

**2. Install the dependencies**

```bash
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

**3. Set your database user and API key**

```bash
export DB_USER="$(whoami)"
export ORS_API_KEY="your-key"
```

Run these again in each new terminal window. Do not put your real API key in `config.py`, because it would be uploaded with your next commit.

**4. Run the app**

```bash
python3 main.py
```

Open http://127.0.0.1:5001 and search for an Atlanta address, such as "Piedmont Park, Atlanta".

## API endpoints

| Endpoint | Method | Purpose |
|---|---|---|
| `/search` | POST | Nearest hospital with and without flooding, plus the top 3 |
| `/route-to` | POST | Flood-safe route to any point, such as a shelter |
| `/geocode` | GET | Address search |
| `/hospital-data` | GET | All hospitals |
| `/get-flood-regions` | GET | All saved flood areas |
| `/add-flood-region` | POST | Save a flood area |
| `/delete-flood-region` | POST | Delete a flood area |
| `/shelters` | GET | Shelters in the visible map area |
| `/weather` | GET | Current weather and official alerts |

## Limitations

- Hospital data covers Georgia only, and official alerts cover the US only.
- Flood areas are drawn by hand, not taken from a live flood feed.
- Hospital opening status and bed availability are not checked.
- It runs on Flask's development server, so it is not ready for public hosting as it is.

## Data sources

[OpenRouteService](https://openrouteservice.org/) (routing and address search) · [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (shelters) · [US National Weather Service](https://www.weather.gov/) (alerts) · [Open-Meteo](https://open-meteo.com/) (weather)
