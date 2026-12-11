import { closeSync, createReadStream, createWriteStream, openSync, readSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { lineFeatures } from './build-data.mjs';
import { stitch } from './geo.mjs';

function shapeKey(properties) {
  const route = properties?.ROUTE_ID ?? properties?.route_id ?? properties?.routeId;
  const seq = properties?.ROUTE_SEQ ?? properties?.route_seq ?? properties?.routeSeq;
  return route != null && seq != null ? `${route}/${seq}` : null;
}

export function readRecord(fd, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const n = readSync(fd, buffer, read, length - read, offset + read);
    if (n === 0) throw new Error('A cached geometry record is incomplete.');
    read += n;
  }
  return JSON.parse(buffer.toString('utf8'));
}

function shapeStore(path, source, index, records) {
  return {
    source, records,
    *lines(id, seq) {
      const key = `${id}/${seq}`;
      const entries = index.get(key);
      if (!entries) return;
      const fd = openSync(path, 'r');
      try {
        for (const [offset, length] of entries) {
          const [storedKey, geometry] = readRecord(fd, offset, length);
          if (storedKey !== key) throw new Error('The transit shape cache changed during setup. Run setup again.');
          yield* stitch(lineFeatures([{ geometry }]).map(item => item.line));
        }
      } finally { closeSync(fd); }
    }
  };
}

function addRecord(index, key, offset, length) {
  if (!index.has(key)) index.set(key, []);
  index.get(key).push([offset, length]);
}

export async function readShapeStore(path) {
  const index = new Map();
  let source, offset = 0, records = 0;
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    const length = Buffer.byteLength(line);
    if (offset === 0) ({ source } = JSON.parse(line));
    else {
      // The first field contains the direction key. Leave the geometry on disk until a route uses it.
      const comma = line.indexOf(',');
      if (comma < 0 || !line.endsWith(']')) throw new Error('Invalid cached transit geometry.');
      const key = JSON.parse(line.slice(1, comma));
      addRecord(index, key, offset, length);
      records++;
    }
    offset += length + 1;
  }
  if (!source || !records) throw new Error('No matching alignments in the cached transit geometry.');
  return shapeStore(path, source, index, records);
}

export async function writeShapeStore(path, input, source, expected) {
  const pending = `${path}.${randomUUID()}.tmp`;
  const index = new Map();
  const header = `${JSON.stringify({ source })}\n`;
  let offset = Buffer.byteLength(header), records = 0;
  async function* rows() {
    yield header;
    for await (const feature of input) {
      const key = shapeKey(feature.properties);
      const geometry = feature.geometry;
      if (!expected.has(key) || !['LineString', 'MultiLineString'].includes(geometry?.type)) continue;
      const text = JSON.stringify([key, geometry]);
      const length = Buffer.byteLength(text);
      addRecord(index, key, offset, length);
      records++;
      offset += length + 1;
      yield `${text}\n`;
    }
  }
  try {
    await pipeline(rows(), createWriteStream(pending, { flags: 'wx' }));
    if (!records) throw new Error('The source contains no line shapes matching the published route and direction IDs.');
    await rename(pending, path);
    return shapeStore(path, source, index, records);
  } finally { await rm(pending, { force: true }); }
}
