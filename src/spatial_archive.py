"""Convert the required public-data layers into Jetlag's GeoJSON cache format."""

import json
import math
import re
import sys
from pathlib import PurePosixPath
from zipfile import BadZipFile, ZipFile


def write_collection(out, features, source):
    with open(out, 'w', encoding='utf-8') as output:
        output.write('{"type":"FeatureCollection","source":')
        output.write(json.dumps(source))
        output.write(',"features":[')
        for i, feature in enumerate(features):
            if i:
                output.write(',')
            json.dump(feature, output, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        output.write(']}')


def normalize(name):
    return re.sub(r'\W|_', '', name).casefold()


def simple_geometry(geometry):
    kind = geometry.get('type')
    if kind not in ('LineString', 'MultiLineString'):
        return None
    parts = [geometry['coordinates']] if kind == 'LineString' else geometry['coordinates']
    lines = []
    for part in parts:
        if len(part) < 2 or not all(all(isinstance(n, (int, float)) and math.isfinite(n) for n in p[:2]) for p in part):
            continue
        lines.append([p[:3] if len(p) >= 3 and isinstance(p[2], (int, float)) and math.isfinite(p[2]) else p[:2] for p in part])
    if lines:
        return {'type': kind, 'coordinates': lines[0] if kind == 'LineString' else lines}
    return None


def geojson_members(zipped, config):
    expected = [normalize(name) for name in config['names']]
    for member in zipped.infolist():
        path = PurePosixPath(member.filename)
        if member.file_size > 32 * 1024 ** 2 or path.suffix.casefold() not in {'.json', '.geojson'} or not any(name in normalize(path.stem) for name in expected):
            continue
        with zipped.open(member) as source:
            collection = json.load(source)
        for item in collection.get('features', []):
            props = item.get('properties') or {}
            if set(config['fields']).issubset({key.upper() for key in props}):
                geometry = simple_geometry(item.get('geometry') or {})
                if geometry:
                    yield {'type': 'Feature', 'properties': props, 'geometry': geometry}
        return


def route_key(properties):
    props = {normalize(key): value for key, value in properties.items()}
    route, direction = props.get('routeid'), props.get('routeseq')
    values = [int(v) if isinstance(v, float) and v.is_integer() else v for v in (route, direction)]
    return f'{values[0]}/{values[1]}'


def spatial_features(archive, config):
    with ZipFile(archive) as zipped:
        names = [PurePosixPath(member.filename.replace('\\', '/')) for member in zipped.infolist()]
        direct = geojson_members(zipped, config)
        first = next(direct, None)
        if first:
            yield first
            yield from direct
            return

    import fiona
    from fiona.model import to_dict
    from fiona.transform import transform_geom

    gdb_paths = {
        '/'.join(path.parts[:i + 1]) for path in names for i, part in enumerate(path.parts)
        if part.lower().endswith('.gdb')
    }
    files = sorted(gdb_paths, key=lambda path: (path.count('/'), path))
    files += [str(path) for path in names if path.suffix.lower() in {'.gpkg', '.geojson', '.shp'}]
    expected = {normalize(name) for name in config['names']}
    candidates = []
    for path in files:
        if path.startswith('/') or '..' in PurePosixPath(path).parts or path.startswith('__MACOSX/'):
            continue
        data = f'/vsizip/{archive}/{path}'
        try:
            for layer in fiona.listlayers(data):
                with fiona.open(data, layer=layer) as dataset:
                    if 'linestring' not in str(dataset.schema['geometry']).lower():
                        continue
                    fields = {field.upper() for field in dataset.schema['properties']}
                    if not set(config['fields']).issubset(fields):
                        continue
                    exact = normalize(layer) in expected or normalize(PurePosixPath(path).stem) in expected
                    if exact or config['fields']:
                        candidates.append((not exact, data, layer))
        except fiona.errors.DriverError:
            continue
    if not candidates:
        raise ValueError('No matching line layer in the archive')
    _, data, layer = min(candidates)
    with fiona.open(data, layer=layer) as dataset:
        if not dataset.crs:
            raise ValueError(f'{layer} has no coordinate reference system')
        expected = set(config.get('expected', []))
        for feature in dataset.filter(where=config.get('where')):
            props = {k.upper(): v for k, v in dict(feature.properties).items()}
            if feature.geometry is None or (expected and route_key(props) not in expected):
                continue
            geometry = transform_geom(dataset.crs, 'EPSG:4326', feature.geometry)
            result = simple_geometry(to_dict(geometry))
            if result:
                kept = {key: props[key] for key in ('ROUTE_NUM', 'ROUTE_ID', 'ROUTE_SEQ', 'ELEVATION') if key in props}
                yield {'type': 'Feature', 'properties': kept, 'geometry': result}


def waypoint_features(archive, config):
    expected = set(config.get('expected', []))
    route_ids = {key.split('/')[0] for key in expected}
    with ZipFile(archive) as zipped:
        for member in zipped.infolist():
            match = re.fullmatch(r'(\d+)-[OI]\.json', PurePosixPath(member.filename).name)
            if not match or (route_ids and match[1] not in route_ids):
                continue
            with zipped.open(member) as source:
                data = json.load(source)
            for feature in data.get('features', []):
                geometry = feature.get('geometry') or {}
                if geometry.get('type') in ('LineString', 'MultiLineString') and (not expected or route_key(feature.get('properties') or {}) in expected):
                    yield feature


def walkable(tags):
    allowed = {'yes', 'designated', 'permissive', 'public'}
    blocked = {'no', 'private', 'customers', 'delivery', 'permit', 'use_sidepath', 'destination'}
    streets = {'living_street', 'residential', 'unclassified', 'tertiary', 'tertiary_link', 'secondary',
               'secondary_link', 'primary', 'primary_link', 'service', 'pedestrian', 'footway', 'path', 'track', 'steps'}
    highway, foot = tags.get('highway'), tags.get('foot')
    if highway in ('motorway', 'motorway_link', 'trunk', 'trunk_link', 'construction', 'proposed') or tags.get('area') == 'yes':
        return False
    if foot in blocked or not highway:
        return False
    if foot in allowed:
        return True
    return highway in streets and tags.get('access') not in blocked and tags.get('motorroad') != 'yes'


def osm_features(filename):
    import osmium

    path_types = {'footway', 'path', 'steps', 'pedestrian', 'cycleway'}
    for way in osmium.FileProcessor(filename).with_locations():
        if not way.is_way() or not walkable(way.tags):
            continue
        on_road = way.tags.get('highway') not in path_types
        points, refs = [], []
        for node in way.nodes:
            if node.location.valid():
                points.append([node.lon, node.lat])
                refs.append(node.ref)
            else:
                if len(points) >= 2:
                    yield osm_line(points, refs, on_road)
                points, refs = [], []
        if len(points) >= 2:
            yield osm_line(points, refs, on_road)


def osm_line(points, refs, on_road):
    return {'type': 'Feature', 'properties': {'NODE_REFS': refs, 'ON_ROAD': on_road},
            'geometry': {'type': 'LineString', 'coordinates': points}}


def mtr_bus_features(filename, config):
    import osmium

    members = {}
    refs = set(config['routes'])
    for relation in osmium.FileProcessor(filename, osmium.osm.RELATION):
        tags = relation.tags
        owner = ' '.join(tags.get(key, '') for key in ('operator', 'operator:en', 'operator:zh', 'network', 'network:en', 'network:zh', 'name'))
        if tags.get('route') != 'bus' or tags.get('ref') not in refs or not re.search(r'MTR|港鐵|港铁|九廣鐵路|KCR|Kowloon.Canton', owner, re.I):
            continue
        for member in relation.members:
            if member.type == 'w' and not re.search(r'platform|stop', member.role):
                members.setdefault(member.ref, []).append((tags.get('ref'), relation.id))
    for way in osmium.FileProcessor(filename).with_locations():
        if not way.is_way() or way.id not in members or not all(node.location.valid() for node in way.nodes):
            continue
        coordinates = [[node.lon, node.lat] for node in way.nodes]
        if len(coordinates) > 1:
            for ref, relation in members[way.id]:
                yield {'type': 'Feature', 'properties': {'ref': ref, 'relation': relation},
                       'geometry': {'type': 'LineString', 'coordinates': coordinates}}


def main():
    kind, archive, out, details = sys.argv[1:]
    config = json.loads(details)
    if kind == 'spatial':
        write_collection(out, spatial_features(archive, config), config['source'])
    elif kind == 'waypoints':
        write_collection(out, waypoint_features(archive, config), 'HK Bus Crawling CSDI waypoints')
    elif kind == 'osm':
        write_collection(out, osm_features(archive), 'OpenStreetMap pedestrian network')
    elif kind == 'mtr-bus':
        write_collection(out, mtr_bus_features(archive, config), 'OpenStreetMap MTR Bus routes')
    elif kind == 'ferry-gtfs':
        from ferry_gtfs import read_ferry_gtfs
        read_ferry_gtfs(archive, out)
    elif kind == 'ferry-xml':
        from ferry_xml import ferry_xml_features
        write_collection(out, ferry_xml_features(archive), 'Transport Department ferry routes, stops and fares (XML)')
    else:
        raise ValueError(f'Unexpected archive type {kind}')


if __name__ == '__main__':
    try:
        main()
    except (BadZipFile, ImportError, ValueError, OSError) as error:
        sys.exit(str(error))
