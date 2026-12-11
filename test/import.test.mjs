import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';
import { fetchArcGIS } from '../src/sources.mjs';
import { loadRouter } from '../src/snapshot.mjs';
import { streamFeatures } from '../src/feature-stream.mjs';

const run = promisify(execFile);
const fixturePython = `
import json, sys
from pathlib import Path
from zipfile import ZipFile
root = Path(sys.argv[1])
raw = root / 'raw'
raw.mkdir()
def line(props, coords):
    return {'type': 'Feature', 'properties': props, 'geometry': {'type': 'LineString', 'coordinates': coords}}
def collection(features):
    return {'type': 'FeatureCollection', 'features': features}
def zipped(path, files):
    with ZipFile(path, 'w') as archive:
        for name, data in files.items():
            archive.writestr(name, json.dumps(data))
start, mid, end = [114.15, 22.35], [114.153, 22.35], [114.156, 22.35]
roads = [line({'ROUTE_NUM': n}, [[114.14, 22.40 + n / 1000], [114.16, 22.40 + n / 1000]]) for n in range(1, 11)]
zipped(raw / 'roads.zip', {'RoadNetwork/CENTERLINE.geojson': collection(roads)})
walk = line({}, [start + [8], mid + [8], end + [8]])
zipped(raw / 'walking.zip', {'3D_Pedestrian_Network/PedestrianRoute.geojson': collection([walk])})
shapes = {}
for code, number, a, b in [('BUS', 1001, start, mid), ('GMB', 2001, mid, end)]:
    points = [{'type': 'Feature', 'properties': {'routeId': number, 'routeSeq': 1, 'stopSeq': i + 1,
              'stopId': i + 1, 'stopPickDrop': 3, 'stopNameE': name, 'routeNameE': str(number)},
              'geometry': {'type': 'Point', 'coordinates': p}} for i, (name, p) in enumerate([('Start', a), ('End', b)])]
    (raw / ('JSON_' + code + '.json')).write_text(json.dumps(collection(points)))
    alignment = [a, [114.151, 22.351], b] if code == 'BUS' else [a, b]
    shapes['route-waypoints-gh-pages/' + str(number) + '-O.json'] = collection([line({'ROUTE_ID': number, 'ROUTE_SEQ': 1}, alignment)])
zipped(root / 'mirrored.zip', shapes)
`;

test('setup uses local spatial ZIPs and the complete CSDI waypoint mirror after service errors', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jetlag-import-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await run('python3', ['-c', fixturePython, directory]);
  const bootstrap = `
    import { readFile } from 'node:fs/promises';
    import { join } from 'node:path';
import { Readable } from 'node:stream';
    globalThis.fetch = async url => {
      if (String(url).includes('codeload.github.com')) {
        return new Response(await readFile(join(process.env.JETLAG_DATA_DIR, 'mirrored.zip')));
      }
      return new Response(null, { status: 404 });
    };
    await import('./src/prepare.mjs');
  `;
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', bootstrap], {
    cwd: new URL('../', import.meta.url), env: { ...process.env, JETLAG_DATA_DIR: directory }
  });
  assert.match(stdout, /bus-shapes: HK Bus Crawling mirror of CSDI/);
  assert.match(stdout, /minibus-shapes: HK Bus Crawling mirror of CSDI/);
  const graph = JSON.parse(await readFile(join(directory, 'network.json'), 'utf8'));
  assert.equal(graph.roads.length, 10);
  assert.equal(graph.walking[0].line[0][2], 8);
  assert.equal(graph.sources.bus, 'HK Bus Crawling CSDI waypoints');
  const router = await loadRouter(join(directory, 'network.json'));
  const journey = router.plan({ start: { name: 'A', point: [114.15, 22.35] }, end: { name: 'B', point: [114.156, 22.35] },
    access: 0, egress: 0, transfers: [0] });
  assert.deepEqual(journey.legs.map(leg => leg.mode), ['walk', 'bus', 'walk', 'minibus', 'walk']);
  assert.deepEqual(journey.legs[1].line, [[114.15, 22.35], [114.151, 22.351], [114.153, 22.35]]);
});

test('queries a known ArcGIS layer directly and preserves the full 3D path across pages', async t => {
  const base = 'https://example.test/FeatureServer';
  const coordinate = [114.15, 22.35, 10];
  t.mock.method(globalThis, 'fetch', async raw => {
    const url = new URL(raw);
    assert.equal(`${url.origin}${url.pathname}`, `${base}/0/query`);
    if (url.searchParams.has('returnIdsOnly')) return Response.json({ objectIds: Array.from({ length: 401 }, (_, i) => i + 1) });
    assert.equal(url.searchParams.get('returnZ'), 'true');
    const ids = url.searchParams.get('objectIds').split(',');
    return Response.json({ features: ids.map(id => ({ attributes: { ROUTE_ID: +id, ROUTE_SEQ: 1 }, geometry: { paths: [[coordinate, [114.16, 22.35, 15]]] } })) });
  });
  const result = await fetchArcGIS({ layer: 0, properties: 'ROUTE_ID,ROUTE_SEQ' }, base);
  assert.equal(result.features.length, 401);
  assert.deepEqual(result.features[400].geometry.coordinates[0][0], coordinate);
});

test('streams GeoJSON features through chunk boundaries and preserves escaped names and coordinates', async () => {
  const shape = { type: 'Feature', properties: { name: '香港「}」"' },
    geometry: { type: 'LineString', coordinates: [[114.15, 22.35], [114.16, 22.36]] } };
  const sample = JSON.stringify({ type: 'FeatureCollection', crs: { properties: { features: ['ignored'] } }, features: [shape, shape] });
  const rows = [];
  for await (const row of streamFeatures(Readable.from([...Buffer.from(sample)].map(byte => Buffer.from([byte]))))) rows.push(row);
  assert.deepEqual(rows, [shape, shape]);
});
