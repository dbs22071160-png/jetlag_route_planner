"""Read just the ferry rows from the Transport Department GTFS archive."""

import csv
import json
from collections import defaultdict
from io import TextIOWrapper
from pathlib import PurePosixPath
from zipfile import ZipFile


def read_ferry_gtfs(path, output):
    with ZipFile(path) as archive:
        files = {PurePosixPath(name).name: name for name in archive.namelist()}

        def rows(filename):
            if filename in files:
                with TextIOWrapper(archive.open(files[filename]), encoding='utf-8-sig', newline='') as source:
                    yield from csv.DictReader(source)

        routes = {row['route_id']: row for row in rows('routes.txt') if row['route_type'] == '4'}
        trips = {}
        sample = {}
        for row in rows('trips.txt'):
            route = row['route_id']
            if route not in routes:
                continue
            parts = row['trip_id'].split('-')
            if len(parts) != 4 or parts[0] != route or not parts[1].isdigit() or not parts[3].isdigit():
                continue
            key = f'{route}/{parts[1]}'
            trips[row['trip_id']] = (key, f'gtfs-ferry:{row["service_id"]}', parts[3])
            sample.setdefault(key, row['trip_id'])

        frequency = defaultdict(list)
        for row in rows('frequencies.txt'):
            if row['trip_id'] in trips:
                frequency[row['trip_id']].append(row)

        bands = defaultdict(lambda: defaultdict(dict))
        for trip, (key, service, time) in trips.items():
            pulses = frequency.get(trip)
            if pulses:
                for row in pulses:
                    bands[key][service][row['start_time']] = [row['end_time'], row['headway_secs']]
            else:
                bands[key][service][time] = None

        services = {service for _, service, _ in trips.values()}
        days = {}
        date_rules = {}
        week = 'sunday monday tuesday wednesday thursday friday saturday'.split()
        for row in rows('calendar.txt'):
            service = f'gtfs-ferry:{row["service_id"]}'
            if service in services:
                days[service] = [int(row[day]) for day in week]
                date_rules[service] = {'start': row['start_date'], 'end': row['end_date'], 'exceptions': {}}
        for row in rows('calendar_dates.txt'):
            service = f'gtfs-ferry:{row["service_id"]}'
            if service in services:
                days.setdefault(service, [0] * 7)
                rule = date_rules.setdefault(service, {'exceptions': {}})
                rule['exceptions'][row['date']] = row['exception_type'] == '1'

        # One representative trip per direction provides pier order for GTFS-only services.
        trip_keys = {trip: key for key, trip in sample.items()}
        stop_times = defaultdict(list)
        for row in rows('stop_times.txt'):
            key = trip_keys.get(row['trip_id'])
            if key:
                stop_times[key].append(row)
        pier_ids = {row['stop_id'] for records in stop_times.values() for row in records}
        piers = {row['stop_id']: row for row in rows('stops.txt') if row['stop_id'] in pier_ids}
        groups = []
        for key, records in stop_times.items():
            id, seq = key.split('/')
            route = routes[id]
            stops = []
            for row in sorted(records, key=lambda item: int(item['stop_sequence'])):
                pier = piers.get(row['stop_id'])
                if not pier or not pier['stop_lon'] or not pier['stop_lat']:
                    break
                stops.append({'id': row['stop_id'], 'name': pier['stop_name'],
                              'point': [float(pier['stop_lon']), float(pier['stop_lat'])],
                              'pickup': row.get('pickup_type') != '1', 'dropoff': row.get('drop_off_type') != '1'})
            if len(stops) == len(records) and len(stops) > 1:
                groups.append({'id': id, 'seq': seq,
                               'name': route.get('route_long_name') or route.get('route_short_name'),
                               'stops': stops})

    if not bands or not days:
        raise ValueError('The GTFS archive did not contain ferry departures and service calendars.')
    with open(output, 'w', encoding='utf-8') as target:
        json.dump({'bands': bands, 'days': days, 'dateRules': date_rules, 'groups': groups}, target, ensure_ascii=False)
