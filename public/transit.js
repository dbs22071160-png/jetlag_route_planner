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

export function transportStyle({ mode, operator }) {
  if (mode === 'ferry' && operator && operator !== 'FERRY') return { ...modes.ferry, name: operator };
  if (mode !== 'bus') return modes[mode] ?? modes.bus;
  const operators = (operator ?? '').toUpperCase().split('+').map(code => buses[code === 'NWFB' ? 'CTB' : code]).filter(Boolean);
  const [first, second] = operators;
  return second ? { name: `${first.name} / ${second.name}`, color: first.color, secondary: second.color } : first ?? modes.bus;
}
