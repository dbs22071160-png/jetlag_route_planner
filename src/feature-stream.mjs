import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';

function featuresStart(header) {
  let level = 0;
  let start = -1;
  let escape = false;
  for (let i = 0; i < header.length; i++) {
    const char = header[i];
    if (start !== -1) {
      if (escape) escape = false;
      else if (char === '\\') escape = true;
      else if (char === '"') {
        if (level === 1 && header.slice(start, i + 1) === '"features"') {
          const array = /^\s*:\s*\[/.exec(header.slice(i + 1));
          if (array) return i + 1 + array[0].length;
        }
        start = -1;
      }
    } else if (char === '"') start = i;
    else if (char === '{' || char === '[') level++;
    else if (char === '}' || char === ']') level--;
  }
  return -1;
}

// Only hold the collection header and the current feature in memory. A feature may span chunks.
export async function* streamFeatures(stream) {
  let state = 'header';
  let feature = '';
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let separator = false;
  let seen = false;
  for await (const chunk of stream.setEncoding('utf8')) {
    let start = 0;
    if (state === 'header') {
      feature += chunk;
      start = featuresStart(feature);
      if (start === -1) {
        if (feature.length > 65536) throw new Error('The GeoJSON features array was not found in the collection header.');
        continue;
      }
      state = 'features';
    }
    const text = start ? feature : chunk;
    if (start) feature = '';
    let part = start;
    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (depth === 0) {
        if (/\s/.test(char)) continue;
        if (char === ']' && (!seen || separator)) return;
        if (char === ',' && separator) { separator = false; continue; }
        if (char !== '{' || separator) throw new Error('Invalid GeoJSON feature array.');
        depth = 1;
        part = i;
      } else if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === '{' || char === '[') depth++;
      else if (char === '}' || char === ']') {
        depth--;
        if (depth === 0) {
          yield JSON.parse(feature + text.slice(part, i + 1));
          feature = '';
          separator = true;
          seen = true;
        }
      }
    }
    if (depth) feature += text.slice(part);
  }
  throw new Error('The GeoJSON features array ended before its closing bracket.');
}

export const featuresFromFile = path => streamFeatures(createReadStream(path));
export const featuresFromResponse = response => streamFeatures(Readable.fromWeb(response.body));
