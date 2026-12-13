"""Join the Transport Department's local ferry routes, stop sequences and piers."""

from collections import defaultdict
from pathlib import Path
from xml.etree import ElementTree


def records(filename, required):
    for _, element in ElementTree.iterparse(filename, events=('end',)):
        fields = {child.tag.rsplit('}', 1)[-1].upper(): (child.text or '').strip() for child in element if not len(child)}
        if required <= fields.keys():
            yield fields
            element.clear()


def ferry_xml_features(directory):
    directory = Path(directory)
    routes = {item['ROUTE_ID']: item for item in records(directory / 'ROUTE_FERRY.xml', {'ROUTE_ID', 'ROUTE_NAMEE'})}
    stops = {item['STOP_ID']: item for item in records(directory / 'STOP_FERRY.xml', {'STOP_ID', 'X', 'Y'})}
    sequences = defaultdict(list)
    for item in records(directory / 'RSTOP_FERRY.xml', {'ROUTE_ID', 'ROUTE_SEQ', 'STOP_ID', 'STOP_SEQ'}):
        sequences[(item['ROUTE_ID'], item['ROUTE_SEQ'])].append(item)
    for (route_id, bound), rows in sequences.items():
        route = routes.get(route_id)
        if not route or len(rows) < 2 or any(row['STOP_ID'] not in stops for row in rows):
            continue
        features = []
        for row in rows:
            pier = stops[row['STOP_ID']]
            try:
                east, north = float(pier['X']), float(pier['Y'])
            except ValueError:
                break
            features.append({'type': 'Feature', 'geometry': {'type': 'Point', 'coordinates': [east, north]},
                             'properties': {'routeId': route_id, 'routeSeq': bound, 'stopId': row['STOP_ID'],
                                            'stopSeq': row['STOP_SEQ'], 'stopPickDrop': row.get('STOP_PICK_DROP'),
                                            'stopNameE': row.get('STOP_NAMEE'), 'stopNameC': row.get('STOP_NAMEC'),
                                            'stopNameS': row.get('STOP_NAMES'), 'companyCode': route.get('COMPANY_CODE'),
                                            'district': route.get('DISTRICT'), 'routeNameE': route['ROUTE_NAMEE'],
                                            'journeyTime': route.get('JOURNEY_TIME'), 'fullFare': route.get('FULL_FARE'),
                                            'serviceMode': route.get('SERVICE_MODE'), 'specialType': route.get('SPECIAL_TYPE')}})
        if len(features) == len(rows):
            yield from features
