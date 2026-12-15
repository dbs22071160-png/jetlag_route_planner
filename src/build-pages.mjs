import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { loadNetwork } from './snapshot.mjs';
import { graphFile, pool } from './sources.mjs';
import { DistrictIndex } from './districts.mjs';

const gzipAsync = promisify(gzip);
const root = fileURLToPath(new URL('../', import.meta.url));
const destination = join(root, 'dist');
const modules = ['arrivals', 'build-data', 'districts', 'ferry-status', 'geo', 'heap', 'hk-grid', 'journey-api', 'options', 'router', 'timetable', 'transit-metadata', 'walking'];

async function build() {
  const gameOrigin = process.env.JETLAG_GAME_API ? new URL(process.env.JETLAG_GAME_API) : null;
  if (gameOrigin && gameOrigin.protocol !== 'https:') throw new Error('JETLAG_GAME_API must use HTTPS.');
  const gameMeta = gameOrigin ? `  <meta name="jetlag-game-api" content="${gameOrigin.origin}">\n` : '';
  const [{ data, calendar, readGeometry }, gameMap] = await Promise.all([
    loadNetwork(graphFile), readFile(join(root, 'public', 'game-map.json'), 'utf8').then(JSON.parse)
  ]);
  const districts = new DistrictIndex(gameMap);
  const pending = await mkdtemp(join(root, '.pages-'));
  try {
    const geometryDirectory = join(pending, 'data', 'geometry');
    await Promise.all(['src', 'static', 'data/geometry'].map(path => mkdir(join(pending, path), { recursive: true })));
    const index = await readFile(join(root, 'index.html'), 'utf8');
    await Promise.all([
      writeFile(join(pending, 'index.html'), index.replace('</head>', `  <meta name="jetlag-static" content="true">\n${gameMeta}</head>`)),
      writeFile(join(pending, '.nojekyll'), ''),
      cp(join(root, 'public'), join(pending, 'public'), { recursive: true }),
      copyFile(join(root, 'static/planner-worker.mjs'), join(pending, 'static/planner-worker.mjs')),
      ...modules.map(name => copyFile(join(root, 'src', `${name}.mjs`), join(pending, 'src', `${name}.mjs`)))
    ]);

    console.log(`Compressing geometry for ${data.patterns.length} service sections…`);
    const written = new Set();
    const geometrySizes = await pool(data.patterns, 6, async pattern => {
      const shape = pattern.legs ?? readGeometry(pattern.geometry);
      pattern.districtHops = districts.rideHops(pattern, shape, data.stops);
      const json = JSON.stringify(shape);
      // Content-based filenames prevent an older open tab from drawing a different route after a deploy.
      const key = createHash('sha256').update(json).digest('hex').slice(0, 32);
      pattern.geometry = key;
      delete pattern.legs;
      if (written.has(key)) return 0;
      written.add(key);
      const compressed = await gzipAsync(json);
      await writeFile(join(geometryDirectory, `${key}.json.gz`), compressed);
      return compressed.length;
    });
    delete data.geometryFile;
    const network = await gzipAsync(JSON.stringify({ network: data, calendar: { ...calendar, holidays: [...calendar.holidays] } }));
    await writeFile(join(pending, 'data', 'network.json.gz'), network);
    const total = geometrySizes.reduce((sum, size) => sum + size, network.length);
    if (total > 990_000_000) throw new Error('The routing data exceeds the GitHub Pages site size limit.');

    await rm(destination, { recursive: true, force: true });
    await rename(pending, destination);
    console.log(`Built dist/ with ${(total / 1e6).toFixed(1)} MB of routing data. Initial network download is ${(network.length / 1e6).toFixed(1)} MB.`);
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

try { await build(); }
catch (error) {
  console.error(error.code === 'ENOENT' ? 'The routing snapshot or one of its companion files is missing. Run npm run setup before building for Pages.' : error.message);
  process.exitCode = 1;
}
