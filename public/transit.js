const buses = {
  KMB: { name: 'KMB', color: '#f76c73' },
  CTB: { name: 'Citybus', color: '#ffdb43' },
  LWB: { name: 'Long Win', color: '#ff9c50' },
  NLB: { name: 'New Lantao Bus', color: '#a0d65a' }
};

const modes = {
  bus: { name: 'Bus', color: '#ffc36d' },
  minibus: { name: 'Green minibus', color: '#58da8d' },
  mtrBus: { name: 'MTR Bus', color: '#cba1ff' },
  mtr: { name: 'MTR', color: '#f38ccc' },
  lightRail: { name: 'Light Rail', color: '#ffce9e' },
  ferry: { name: 'Ferry', color: '#5adbd4' },
  tram: { name: 'Tram', color: '#afd0ff' },
  peak: { name: 'Peak Tram', color: '#ffabae' }
};

// A journey has at most seven rides and eight walks.
const walkColors = ['#c4d0dd', '#f2dfba', '#bdddb4', '#dfbfeb', '#b8deee', '#f4c5bb', '#e8e7a8', '#c9c5f2'];
const alternateRideColors = ['#8ec6ff', '#ffe680', '#70edb5', '#ff9fc9', '#f3acff', '#ffa78c'];

export function transportStyle({ mode, operator }) {
  if (mode === 'ferry' && operator && operator !== 'FERRY') return { ...modes.ferry, name: operator };
  if (mode !== 'bus') return modes[mode] ?? modes.bus;
  const operators = (operator ?? '').toUpperCase().split('+').map(code => buses[code === 'NWFB' ? 'CTB' : code]).filter(Boolean);
  const [first, second] = operators;
  return second ? { name: `${first.name} / ${second.name}`, color: first.color, secondary: second.color } : first ?? modes.bus;
}

export function journeyLegStyles(legs) {
  const used = new Set();
  let walks = 0, alternates = 0;
  return legs.map(leg => {
    if (leg.mode === 'walk') return { name: 'Walk', color: walkColors[walks++] };
    const style = transportStyle(leg);
    const colors = [style.color, style.secondary].filter(color => color && !used.has(color));
    const color = colors[0] ?? alternateRideColors[alternates++];
    const secondary = colors[1];
    used.add(color);
    if (secondary) used.add(secondary);
    return { ...style, color, secondary };
  });
}
