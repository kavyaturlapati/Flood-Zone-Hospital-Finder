import os

# ---------------------------------------------------------------
# All settings live in this one file.
# You can edit the values below directly, or set them as
# environment variables (DB_USER, DB_PASSWORD, ORS_API_KEY, ...).
# ---------------------------------------------------------------

DATABASE = {
    'database': os.environ.get('DB_NAME', 'ms_project'),
    'user': os.environ.get('DB_USER', 'syam'),          # your Mac username (run: whoami)
    'password': os.environ.get('DB_PASSWORD', ''),      # Postgres.app has no password by default
    'host': os.environ.get('DB_HOST', 'localhost'),
    'port': os.environ.get('DB_PORT', '5432'),
}

# Free key from https://openrouteservice.org (Dashboard -> Tokens)
ORS_API_KEY = os.environ.get('ORS_API_KEY', 'PASTE_YOUR_OPENROUTESERVICE_KEY_HERE')

# How many hospitals to try (in batches of 5) before giving up when
# no flood-safe route or detour exists. Each hospital can cost 2 API
# calls (normal route + detour), so 10 keeps us under the free limit.
MAX_HOSPITALS_TO_CHECK = 10
