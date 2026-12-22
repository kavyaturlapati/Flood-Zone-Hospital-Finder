# FloodZone Hospital Finder – A Routing System during Flood Conditions

Finds the nearest hospital during normal and flood conditions. Users can draw flood
areas on the map; the app reroutes to the nearest hospital whose route avoids them.
See `CHANGES.md` for the improvements made to the base project.

## Requirements
1. Python 3.12 or 3.13
2. PostgreSQL with PostGIS (on macOS, Postgres.app includes both)
3. A free OpenRouteService API key – https://openrouteservice.org/

## Setup (macOS)
```
createdb ms_project
psql -d ms_project -f setup_database.sql
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```
(With Postgres.app, `createdb` and `psql` are in
`/Applications/Postgres.app/Contents/Versions/latest/bin/`.)

Set your database user and API key in the terminal before running the app:
```
export DB_USER="$(whoami)"
export ORS_API_KEY="your-key"
```
Run these again in each new terminal window. Do not put your real API key in
`config.py`, because it would be uploaded with your next commit.

## Run
```
python3 main.py
```
Open http://127.0.0.1:5001. Hospital data covers Georgia, USA, so search an Atlanta
address (or right-click the map) to choose a starting point.
