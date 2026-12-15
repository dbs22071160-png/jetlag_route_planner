# Jetlag

Jetlag is a Hong Kong public transport planner. It finds a journey using at least one transit service and avoids travel along the Transport Department’s numbered [Strategic Routes 1–10](https://www.td.gov.hk/en/transport_in_hong_kong/hk_strategic_route_and_exit_number_system/map/index.html). Choose an address, a stop, latitude and longitude, or a point on the map for either endpoint. Set the walking limit at the start, at each interchange and at the destination independently, in minutes. Walking uses 80 metres per minute. The interchange limit accepts 0–6.

## GitHub Pages

In the repository, open **Settings → Pages** and set **Source** to **GitHub Actions**. Push the project to `main` or run **Deploy Jetlag to GitHub Pages** from the **Actions** tab. The workflow prepares the data, builds `dist/` and publishes it. The first run downloads the transport and road datasets. Later runs can reuse the cached snapshot. To refresh the snapshot, delete the `jetlag-snapshot-…` entry under **Actions → Caches** and rerun the workflow. [GitHub Pages publishing settings](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

To build and preview the static site locally, prepare the data once with `npm run setup` or use your existing snapshot, then run:

```sh
npm run build:pages
python3 -m http.server 4173 --directory dist
```

Open [the static preview](http://127.0.0.1:4173). The build uses the root `index.html` and files in `public/`, and puts a complete static site in `dist/`. A browser worker downloads the compressed routing network once per page load. It fetches the original transit alignments for the returned journeys and supports hosting at a repository path such as `/jetlag_route_planner/`.

The static site searches stop names locally and supports map pins and coordinates. Address search and live arrivals depend on the external APIs allowing browser requests from the site. When an arrival feed is inaccessible, Jetlag uses the available timetable or shows a minimum journey time. Basemap tiles also require internet access.

### Host the shared game for GitHub Pages

Run Jetlag's Node API on an HTTPS host. The shared database can be a local SQLite file on a persistent disk or a hosted Turso database. For Pages, the server can run only the game API since Sandbox runs the route planner in a browser worker. [GitHub Pages hosting](https://docs.github.com/en/pages/getting-started-with-github-pages/about-github-pages)

#### Free Render web service with Turso

1. Create a database named `jetlag` on Turso's Free plan. Choose the SQLite/libSQL engine and a region close to the Render service. Copy the database URL and generate a database token with write access. The Turso CLI can also create it with `turso db create jetlag`, get its URL with `turso db show jetlag --url`, and issue the token with `turso db tokens create jetlag`. [Turso pricing](https://turso.tech/pricing) · [Turso HTTP setup](https://docs.turso.tech/sdk/http/reference)
2. In your existing Render **Free Web Service**, set **Build Command** to `npm install`, **Start Command** to `npm start`, and **Health Check Path** to `/api/game/state`. [Render web services](https://render.com/docs/web-services)
3. Set the environment variables below in Render. Keep the database token and game secret in Render's environment settings. Save the changes and deploy the latest `main` commit.

| Render environment variable | Value |
| --- | --- |
| `NODE_VERSION` | `22.x` |
| `JETLAG_GAME_ONLY` | `1` |
| `JETLAG_HOST` | `0.0.0.0` |
| `JETLAG_PAGES_ORIGIN` | Your Pages origin, for example `https://dbs22071160-png.github.io` |
| `JETLAG_GAME_SECRET` | Keep the existing value, or generate one with `openssl rand -hex 32` when starting a new game database |
| `TURSO_DATABASE_URL` | The database URL from Turso. Jetlag accepts `libsql://` and `https://` URLs. |
| `TURSO_AUTH_TOKEN` | The database token from Turso |

Jetlag uses Turso when these two `TURSO_` variables are set. Remove the old `JETLAG_GAME_DATABASE=/var/data/game.sqlite` setting from a free Render service. The deploy log should say `Live game connected to Turso.` and `/api/game/state` on the Render URL should return JSON. Turso stores the teams and claims across Render restarts. Render's Free service can take about a minute to wake after 15 minutes of inactivity. [Render Free service limits](https://render.com/docs/free)

#### A host with a persistent disk

| Backend environment variable | Value |
| --- | --- |
| `JETLAG_GAME_ONLY` | `1` to start without preparing or loading the transit snapshot |
| `JETLAG_HOST` | `0.0.0.0` for a hosted service or `127.0.0.1` behind a reverse proxy on the same host |
| `JETLAG_GAME_DATABASE` | File on the persistent disk, for example `/var/lib/jetlag/game.sqlite` |
| `JETLAG_PAGES_ORIGIN` | The Pages origin, for example `https://dbs22071160-png.github.io` |
| `JETLAG_GAME_SECRET` | A long random secret kept on the backend. Keep the value with backups so existing team passwords continue to work after restoring the database. |

Start the service with `npm start`.

#### Connect the backend to Pages

In the GitHub repository under **Settings → Secrets and variables → Actions → Variables**, set `JETLAG_GAME_API` to the backend's HTTPS origin, such as `https://your-service.onrender.com`, and rerun **Deploy Jetlag to GitHub Pages** from `main`. Create a team and confirm a claim in Live game. Verify that it appears in an incognito window while Live game is visible. A newly created Turso database starts with an empty board.

## Run locally

Requires Node.js 22.13 or later. No npm dependencies are required. Initial data preparation needs internet access and may take several minutes. Install [uv](https://docs.astral.sh/uv/getting-started/installation/) to let setup run a pinned Fiona wheel for File Geodatabase archives and Osmium for the OpenStreetMap fallback. The importer uses Python packages in an isolated environment. On machines without uv, it can use Fiona and Osmium already installed for `python3`.

```sh
cd ~/Downloads/Projects/jetlag
npm run setup
npm start
```

Open [Jetlag on localhost](http://127.0.0.1:4173). Set `PORT` to use another port. The server loads the prepared routing snapshot once at startup and reads the selected transit geometry from its companion file. Keep `network.json` and its matching `transit-*.jsonl` file together in `data/`. Run `npm run setup -- --refresh` and restart the server to incorporate upstream updates. Address search and basemap tiles use internet access. Route searches and stop-name suggestions use the local snapshot.

The server creates `data/game.sqlite` for team accounts and district claims. All browsers using that server see the same board. The database is separate from the transit snapshot and excluded from Git.

Setup reuses any complete downloads in `data/raw/`. For the spatial layers it tries the publisher archives and the CSDI file and feature APIs. If those are unavailable, it can use the HK Bus Crawling bulk mirror of CSDI bus and minibus alignments and a [Geofabrik extract of OpenStreetMap](https://download.geofabrik.de/asia/china/hong-kong.html) for walking. The official numbered centreline is required. The OpenStreetMap fallback preserves mapped connections by node ID and may have different footpath coverage from the Lands Department survey. The walking source appears in **Data & coverage**.

### Add MTR Bus to an existing snapshot

```sh
npm run update-transit
npm start
```

The update builds a small MTR Bus overlay beside the existing snapshot. Restart Jetlag to load it. Full setup also attempts this update. The importer uses [MTR Bus stop and fare CSVs](https://data.gov.hk/en-data/dataset/mtr-data-routes-fares-barrier-free-facilities), the Transport Department stop feed and published [OpenStreetMap bus route geometry](https://wiki.openstreetmap.org/wiki/Hong_Kong/Transport/Routes/MTR). It matches the lines to the ordered stops and applies the Strategic Route filter to each rideable section. **Data & coverage** shows the modes in the loaded graph.

### Import files manually

Put the WGS84 or Hong Kong 1980 Grid GeoJSON FeatureCollections below in `data/raw/`, then run `npm run setup`. Retain the source attributes and the pedestrian Z coordinate if available. For the four spatial layers you can also save the original publisher ZIP download as `roads.zip`, `walking.zip`, `bus-shapes.zip`, or `minibus-shapes.zip` in the same folder. Setup can read zipped GeoJSON and File Geodatabases. The Transport Department also provides a [direct Road Network archive](https://static.data.gov.hk/td/road-network-v2/RdNet_IRNP.gdb.zip) for `roads.zip`.

| File | Layer or download |
| --- | --- |
| `roads.json` | [Transport Department Road Network](https://portal.csdi.gov.hk/geoportal/?datasetId=td_rcd_1638949160594_2844&lang=en), `CENTERLINE` layer with `ROUTE_NUM` |
| `walking.json` | [Lands Department 3D Pedestrian Network](https://portal.csdi.gov.hk/geoportal/?datasetId=landsd_rcd_1637222018065_52265&lang=en), `PedestrianRoute` layer |
| `bus-shapes.json` | [CSDI Bus Route](https://portal.csdi.gov.hk/geoportal/?datasetId=td_rcd_1638844988873_41214&lang=en), route-line layer with `ROUTE_ID` and `ROUTE_SEQ` |
| `minibus-shapes.json` | [CSDI Green Minibus Route](https://portal.csdi.gov.hk/geoportal/?datasetId=td_rcd_1697082463580_57453&lang=en), route-line layer with `ROUTE_ID` and `ROUTE_SEQ` |
| `JSON_BUS.json`, `JSON_GMB.json` | [Transport Department route and fare GeoJSON](https://data.gov.hk/en-data/dataset/hk-td-tis_23-routes-fares-geojson), bus and green minibus stop downloads |

With just those six files the offline import compiles bus and minibus coverage. The automatic import also attempts MTR, Light Rail, ferries, street trams and Peak Tram using [HK Bus Crawling@2021 stop data](https://github.com/hkbus/hk-bus-crawling), [HK Bus Crawling@2021 waypoints](https://github.com/hkbus/route-waypoints), the Transport Department stop feed and [OpenStreetMap tram tracks](https://www.openstreetmap.org/copyright). The site’s **Data & coverage** dialog lists the modes actually present. Patterns with missing, disconnected or unalignable source geometry are omitted. The installer can reuse supplemental files cached in `data/raw/`.

## Routing and timing

- The import matches each ordered set of bus stops to the official direction’s line. The router clips ride legs from that line, preserving its intermediate vertices. A heading-aware spatial match checks the complete alignment against numbered centrelines and removes affected stop-to-stop legs. The geometry tolerance can also exclude closely parallel paths. A simple transverse crossing does not count as riding along the road.
- Walking follows the mapped pedestrian network with short endpoint and stop connectors. A connector cannot cross a mapped Strategic Route. Distinct elevations can keep pedestrian paths separate at overpasses and tunnels. Estimated times cover walking and riding. Service calendars, waiting, live conditions, accessibility constraints and temporary diversions require operator information.
- Rank results by total time, adult fare, interchanges, walking distance or fewest game districts. Jetlag shows up to five distinct sequences of services. It ranks journeys with fewer potentially unavailable services first and flags any leg with a timetable that shows no departures within three hours of reaching the stop. Consecutive rides on the same service are excluded, including shared KMB and Citybus route variants.
- **Leave now** checks operator arrivals for verified KMB, Long Win, Citybus, New Lantao Bus, green minibus and MTR Bus boarding points. **Choose date and time** uses Hong Kong time and published timetables. Each ride shows up to three arrivals the traveller can catch after walking and previous rides. The list can include scheduled times after the last live forecast. When a wait is unknown, the total is shown as a lower bound. **Refresh arrivals** updates a leave-now plan.
- Fare estimates use section fares where a stop matches the fare feed and published adult full fares otherwise. The estimates exclude transfer discounts and concessions. The fare sort puts options with known fares first.
- The server indexes walking links and transit sections locally. Searches add one ride per round and apply that round’s walking limit. The planner uses a bounded candidate search to control response time in dense networks. The results indicate when the search reached its time limit.

### Japanorama HK districts

Use **Layers** to toggle any of the six Japanorama HK overlays. **Divisions** is visible by default and defines the 26 game districts. In **Live game**, create a team with a display name, a login name and a six-digit password. Sign in, select a district and confirm the claim or release for your team. Districts with multiple teams show each team's color. Live claims appear in both tabs and refresh every five seconds while the page is visible. [Japanorama HK map](https://www.google.com/maps/d/u/0/viewer?mid=1tiXt10ujOImuVieEoy_2WV_ILee_rcM)

In **Sandbox**, open **District claims** or click a district on the map. Use **Plan claim** to outline that district in dashed amber and **Remove planned claim** to clear it. These planned claims stay in the current browser tab. Live district colors remain visible while you plan journeys.

**Fewest districts** counts each district entered along the mapped walks and rides once, including the endpoints. For routes with missing sailing alignments, the shown count is a minimum based on the known piers and mapped legs. Journeys with complete alignments take priority within the same service availability group.

### Ferry coverage

Jetlag uses the published pier sequences and adult fare estimates for local ferries and kaitos. Coverage includes both Star Ferry crossings, Hong Kong Water Taxi, and the seasonal North Point–Joss House Bay service. The map shows pier markers for routes whose sailing geometry is unavailable. The planner can start or end at an exact named pier even when the walking data has no path to it. [Transport Department ferry services](https://www.td.gov.hk/en/transport_in_hong_kong/public_transport/ferries/service_details/index.html) · [Ferry routes, piers and fares](https://data.gov.hk/en-data/dataset/hk-td-tis_14-routes-fares-xml) · [Mapped ferry routes](https://wiki.openstreetmap.org/wiki/Hong_Kong/Transport/Routes#Ferry_services)

Published timetables come from the Transport Department's GTFS feed and the cached operator directory. Star Ferry also has a fallback timetable derived from its published headways. Sun Ferry, Hong Kong & Kowloon Ferry, and Fortune Ferry can supply scheduled departure times through their arrival feeds where available. A vessel's ETA is its predicted arrival at the destination. **Data & coverage** also shows Marine Department departures for the two cross-boundary ferry terminals, while journey planning covers local routes. [GTFS schedules](https://data.gov.hk/en-data/dataset/hk-td-tis_11-pt-headway-en) · [Star Ferry timetable](https://www.starferry.com.hk/en/service) · [Cross-boundary departures](https://crossboundaryferryservices.mardep.gov.hk/en/)

To refresh just the ferry data, run `npm run update-ferries -- --refresh`, then restart the local server or rebuild the Pages bundle with `npm run build:pages`. You can also place the publisher's `gtfs.zip` in `data/raw/ferry-gtfs.zip` and optionally save `ROUTE_FERRY.xml`, `RSTOP_FERRY.xml`, and `STOP_FERRY.xml` in `data/raw/` for a local import. The existing walking and bus snapshots are reused.

Run `npm test` for regression checks. After setup, run `npm run benchmark` or `npm run benchmark -- districts` for 36 queries across Hong Kong, including changes in walking limits and interchange counts. It reports average, 95th percentile and longest routing time, plus the average for successful journeys. The average target is five seconds. The benchmark excludes initial data processing, address lookup, external arrival requests and map rendering.
