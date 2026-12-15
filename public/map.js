import { transportStyle } from './transit.js';

const tileSize = 256;
const defaultPoint = [114.143, 22.350];
const labelPoints = [
  ['Tuen Mun', 113.975, 22.396], ['Yuen Long', 114.027, 22.444], ['Tsuen Wan', 114.119, 22.378],
  ['Sha Tin', 114.187, 22.382], ['Tai Po', 114.166, 22.451], ['Sai Kung', 114.273, 22.381],
  ['Kowloon', 114.171, 22.32], ['Central', 114.157, 22.281], ['Hong Kong Island', 114.19, 22.253],
  ['Lantau Island', 113.934, 22.266], ['Cheung Chau', 114.028, 22.203], ['Tseung Kwan O', 114.26, 22.308]
];
const rad = Math.PI / 180;
const coords = ([lon, lat], zoom) => {
  const scale = tileSize * 2 ** zoom;
  return [scale * (lon + 180) / 360, scale * (0.5 - Math.asinh(Math.tan(lat * rad)) / (2 * Math.PI))];
};
const location = ([x, y], zoom) => {
  const scale = tileSize * 2 ** zoom;
  return [x / scale * 360 - 180, Math.atan(Math.sinh((0.5 - y / scale) * 2 * Math.PI)) / rad];
};

export class JourneyMap {
  constructor(canvas, pick) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    const colors = getComputedStyle(canvas);
    this.roadColor = colors.getPropertyValue('--strategic-road').trim();
    this.walkColor = colors.getPropertyValue('--walking-route').trim();
    this.sandboxClaimColor = colors.getPropertyValue('--sandbox-claim').trim();
    this.pick = pick;
    this.center = defaultPoint;
    this.zoom = 11;
    this.roads = [];
    this.tiles = new Map();
    this.showRoads = true;
    this.live = false;
    this.gameLayers = [];
    this.visibleGameLayers = new Set([0]);
    this.districtOwners = new Map();
    this.sandboxClaims = new Set();
    this.districtPatterns = new Map();
    this.legs = [];
    this.pins = [];
    this.focus = -1;
    this.pointers = new Map();
    new ResizeObserver(() => this.render()).observe(canvas);
    canvas.addEventListener('pointerdown', event => this.down(event));
    canvas.addEventListener('pointermove', event => this.move(event));
    canvas.addEventListener('pointerup', event => this.up(event));
    canvas.addEventListener('pointercancel', event => this.up(event, false));
    canvas.addEventListener('wheel', event => {
      event.preventDefault();
      this.scale(-Math.sign(event.deltaY) * 0.35, this.at(event));
    }, { passive: false });
    canvas.addEventListener('keydown', event => {
      const directions = { ArrowLeft: [65, 0], ArrowRight: [-65, 0], ArrowUp: [0, 65], ArrowDown: [0, -65] };
      if (directions[event.key]) this.pan(...directions[event.key]);
      else if (['+', '='].includes(event.key)) this.scale(1);
      else if (event.key === '-') this.scale(-1);
      else return;
      event.preventDefault();
    });
    this.render();
  }

  at(event) {
    const box = this.canvas.getBoundingClientRect();
    return [event.clientX - box.left, event.clientY - box.top];
  }

  down(event) {
    if (event.button !== 0 && event.pointerType !== 'touch') return;
    this.pointers.set(event.pointerId, this.at(event));
    this.canvas.setPointerCapture(event.pointerId);
    this.moved = this.pointers.size > 1;
    this.downPoint = this.at(event);
  }

  move(event) {
    const old = this.pointers.get(event.pointerId);
    if (!old) return;
    const next = this.at(event);
    const second = [...this.pointers].find(([id]) => id !== event.pointerId)?.[1];
    this.pointers.set(event.pointerId, next);
    if (second) {
      const before = Math.hypot(old[0] - second[0], old[1] - second[1]);
      const after = Math.hypot(next[0] - second[0], next[1] - second[1]);
      if (before > 8 && after > 8) this.scale(Math.log2(after / before), second);
      return;
    }
    if (!this.moved && Math.hypot(next[0] - this.downPoint[0], next[1] - this.downPoint[1]) < 4) return;
    this.moved = true;
    this.canvas.classList.add('drag');
    this.pan(next[0] - old[0], next[1] - old[1]);
  }

  up(event, shouldPick = true) {
    if (!this.pointers.delete(event.pointerId)) return;
    this.canvas.classList.remove('drag');
    if (shouldPick && !this.moved) {
      const [x, y] = this.at(event);
      const [cx, cy] = this.worldTopLeft();
      this.pick(location([x + cx, y + cy], this.zoom));
    }
  }

  pan(dx, dy) {
    const [x, y] = coords(this.center, this.zoom);
    this.center = location([x - dx, y - dy], this.zoom);
    this.render();
  }

  scale(delta, point = [this.canvas.clientWidth / 2, this.canvas.clientHeight / 2]) {
    const [left, top] = this.worldTopLeft();
    const anchor = location([left + point[0], top + point[1]], this.zoom);
    this.zoom = Math.min(19, Math.max(9, this.zoom + delta));
    const [x, y] = coords(anchor, this.zoom);
    this.center = location([x - point[0] + this.width / 2, y - point[1] + this.height / 2], this.zoom);
    this.render();
  }

  worldTopLeft(zoom = this.zoom) {
    const factor = 2 ** (this.zoom - zoom);
    const [x, y] = coords(this.center, zoom);
    return [x - this.width / (2 * factor), y - this.height / (2 * factor)];
  }

  fit() {
    const points = this.live ? [] : [...this.pins.filter(Boolean).map(value => value.point),
      ...this.legs.flatMap(leg => leg.mode === 'ferry' && !leg.line.length ? leg.via.map(pier => pier.point) : leg.line)];
    if (points.length < 2) {
      this.center = points[0] ?? defaultPoint;
      this.zoom = points.length ? 14 : (this.width > 760 ? 12 : 11);
    } else {
      const first = coords(points[0], 0);
      let west = first[0], east = first[0], north = first[1], south = first[1];
      for (const point of points) {
        const [x, y] = coords(point, 0);
        west = Math.min(west, x); east = Math.max(east, x); north = Math.min(north, y); south = Math.max(south, y);
      }
      this.center = location([(west + east) / 2, (north + south) / 2], 0);
      const margin = Math.min(144, this.width * 0.35);
      this.zoom = Math.max(9, Math.min(17, Math.log2(Math.min((this.width - margin) / (east - west), (this.height - 145) / (south - north)))));
    }
    this.render();
  }

  render() {
    if (this.frame !== undefined) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      this.paint();
    });
  }

  tile(z, x, y) {
    const key = `${z}/${x}/${y}`;
    if (this.tiles.has(key)) return this.tiles.get(key);
    const image = new Image();
    const tile = { image, status: 'loading' };
    image.onload = () => { tile.status = 'ready'; this.render(); };
    image.onerror = () => { tile.status = 'error'; this.render(); };
    image.src = `https://tile.openstreetmap.org/${key}.png`;
    this.tiles.set(key, tile);
    if (this.tiles.size > 240) this.tiles.delete(this.tiles.keys().next().value);
    return tile;
  }

  paint() {
    const { canvas, ctx } = this;
    const { width, height } = canvas.getBoundingClientRect();
    this.width = width;
    this.height = height;
    if (!width || !height) return;
    const dpr = Math.min(devicePixelRatio, 3);
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#17202b';
    ctx.fillRect(0, 0, width, height);
    const z = Math.floor(this.zoom);
    const [left, top] = this.worldTopLeft(z);
    const factor = 2 ** (this.zoom - z);
    let visible = 0;
    ctx.filter = 'invert(0.88) hue-rotate(187deg) saturate(0.72) brightness(0.88)';
    for (let x = Math.floor(left / tileSize); x <= Math.floor((left + width / factor) / tileSize); x++) {
      for (let y = Math.floor(top / tileSize); y <= Math.floor((top + height / factor) / tileSize); y++) {
        if (y < 0 || y >= 2 ** z) continue;
        const tile = this.tile(z, (x + 2 ** z) % 2 ** z, y);
        if (tile.status !== 'ready') continue;
        visible++;
        ctx.drawImage(tile.image, Math.floor((x * tileSize - left) * factor), Math.floor((y * tileSize - top) * factor),
          Math.ceil(tileSize * factor) + 1, Math.ceil(tileSize * factor) + 1);
      }
    }
    ctx.filter = 'none';
    const [wx, wy] = this.worldTopLeft();
    const screen = point => {
      const [x, y] = coords(point, this.zoom);
      return [x - wx, y - wy];
    };
    if (!visible) this.paintFallback(screen);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const path = points => {
      ctx.beginPath();
      points.forEach((point, index) => {
        const [x, y] = screen(point);
        if (index) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      });
    };
    this.paintGame(screen);
    if (this.showRoads) {
      ctx.strokeStyle = this.roadColor;
      ctx.lineWidth = this.zoom < 13 ? 2 : 3.4;
      ctx.globalAlpha = this.zoom < 13 ? 0.87 : 0.97;
      for (const { line } of this.roads) { path(line); ctx.stroke(); }
      ctx.globalAlpha = 1;
    }
    if (this.live) return;
    for (const [i, leg] of this.legs.entries()) {
      const walk = leg.mode === 'walk';
      const focus = this.focus === i;
      const style = leg.style ?? (walk ? { color: this.walkColor } : transportStyle(leg));
      if (leg.mode === 'ferry' && !leg.line.length) {
        ctx.globalAlpha = this.focus >= 0 && !focus ? 0.35 : 1;
        ctx.fillStyle = style.color;
        ctx.strokeStyle = '#111d2a'; ctx.lineWidth = 2;
        for (const pier of leg.via) {
          const [x, y] = screen(pier.point);
          ctx.beginPath(); ctx.arc(x, y, focus ? 8 : 6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
      if (leg.line.length < 2) continue;
      ctx.globalAlpha = this.focus >= 0 && !focus ? 0.35 : 1;
      path(leg.line);
      ctx.lineWidth = focus ? 10 : 8;
      ctx.strokeStyle = '#111d2a';
      ctx.stroke();
      if (walk) ctx.setLineDash([3, 5]);
      ctx.lineWidth = focus ? 6 : walk ? 3 : 4.5;
      ctx.strokeStyle = style.color;
      ctx.stroke();
      if (style.secondary) {
        ctx.setLineDash([8, 12]);
        ctx.strokeStyle = style.secondary;
        ctx.stroke();
      }
      ctx.setLineDash([]);
      if (!walk && this.zoom >= 13) {
        for (const stop of leg.via.slice(1, -1)) {
          const [x, y] = screen(stop.point);
          ctx.beginPath(); ctx.arc(x, y, 2.6, 0, Math.PI * 2); ctx.fillStyle = '#17202b'; ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
    }
    this.pins.forEach((pin, i) => {
      if (!pin) return;
      const [x, y] = screen(pin.point);
      ctx.beginPath(); ctx.arc(x, y, 12, 0, Math.PI * 2);
      ctx.fillStyle = i === 0 ? '#fff' : '#d6fa65'; ctx.fill();
      ctx.strokeStyle = '#16222d'; ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = '#182330'; ctx.font = 'bold 12px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(i === 0 ? 'A' : 'B', x, y);
    });
  }

  districtFill(colors) {
    if (colors.length === 1) return colors[0];
    const key = colors.join('/');
    if (this.districtPatterns.has(key)) return this.districtPatterns.get(key);
    const tile = document.createElement('canvas');
    tile.width = colors.length * 9;
    tile.height = tile.width;
    const ctx = tile.getContext('2d');
    ctx.lineWidth = 9 / Math.SQRT2;
    colors.forEach((color, index) => {
      ctx.strokeStyle = color;
      for (const shift of [-tile.width, 0, tile.width]) {
        const x = (index + 0.5) * 9 + shift;
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + tile.height, tile.height); ctx.stroke();
      }
    });
    const pattern = this.ctx.createPattern(tile, 'repeat');
    if (this.districtPatterns.size >= 80) this.districtPatterns.clear();
    this.districtPatterns.set(key, pattern);
    return pattern;
  }

  paintGame(screen) {
    const { ctx } = this;
    const polygon = rings => {
      ctx.beginPath();
      for (const ring of rings) {
        ctx.moveTo(...screen(ring[0]));
        for (const point of ring.slice(1)) ctx.lineTo(...screen(point));
        ctx.closePath();
      }
    };
    const pins = [];
    const planned = [];
    let selected;
    for (const [index, layer] of this.gameLayers.entries()) {
      if (!this.visibleGameLayers.has(index)) continue;
      for (const feature of layer.features) {
        if (feature.point) { pins.push(feature); continue; }
        polygon(feature.rings);
        ctx.fillStyle = feature.fill;
        ctx.fill('evenodd');
        ctx.strokeStyle = feature.stroke === '#000000ff' ? '#c2d0df9c' : feature.stroke;
        ctx.lineWidth = feature.width;
        ctx.stroke();
      }
    }
    const divisions = this.gameLayers.findIndex(layer => layer.name === 'Divisions');
    if (this.visibleGameLayers.has(divisions)) for (const feature of this.gameLayers[divisions].features) {
      if (!feature.rings) continue;
      if (feature.name === this.selectedDistrict) selected = feature;
      if (!this.live && this.sandboxClaims.has(feature.name)) planned.push(feature.rings);
      const owners = this.districtOwners.get(feature.name);
      if (!owners?.length) continue;
      polygon(feature.rings);
      ctx.globalAlpha = 0.4;
      ctx.fillStyle = this.districtFill(owners);
      ctx.fill('evenodd');
      ctx.globalAlpha = 1;
    }
    if (selected) {
      polygon(selected.rings);
      ctx.lineWidth = 4;
      ctx.strokeStyle = '#17212e';
      ctx.stroke();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#f5ffd7';
      ctx.stroke();
    }
    if (planned.length) {
      ctx.setLineDash([6, 4]);
      for (const rings of planned) {
        polygon(rings);
        ctx.lineWidth = 4;
        ctx.strokeStyle = '#17212e';
        ctx.stroke();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = this.sandboxClaimColor;
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    for (const pin of pins) {
      const [x, y] = screen(pin.point);
      if (this.gameIcon?.naturalWidth) ctx.drawImage(this.gameIcon, x - 12, y - 24, 24, 24);
      if (this.zoom >= 13) {
        ctx.font = '600 11px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.lineWidth = 3; ctx.strokeStyle = '#17212e'; ctx.fillStyle = '#f2f7fd';
        ctx.strokeText(pin.name, x, y - 24);
        ctx.fillText(pin.name, x, y - 24);
      }
    }
  }

  paintFallback(screen) {
    const { ctx, width, height } = this;
    ctx.strokeStyle = '#293848';
    ctx.lineWidth = 1;
    for (let x = 0; x < width; x += 40) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke(); }
    for (let y = 0; y < height; y += 40) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(width, y); ctx.stroke(); }
    if (this.zoom <= 13) {
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.font = '500 12px system-ui'; ctx.fillStyle = '#c2d0df';
      for (const [name, lon, lat] of labelPoints) {
        const [x, y] = screen([lon, lat]);
        ctx.fillText(name, x, y);
      }
    }
    ctx.font = '500 12px system-ui'; ctx.textAlign = 'left'; ctx.fillStyle = '#b1bed0';
    ctx.fillText('Basemap tiles unavailable', 17, height - 54);
  }
}
