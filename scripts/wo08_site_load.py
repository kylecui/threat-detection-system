#!/usr/bin/env python3
"""WO-08 isolated application workload for the approved 192.168.100.8 acceptance node.

Requires Python 3.11+, paramiko and paho-mqtt 2.x. The run uses only synthetic
customers and freshly bound devices, requires the site's verified SSH host key,
and has fixed capacity and duration limits. Credentials stay in the local input file.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import http.client
import json
import math
from pathlib import Path
import re
import secrets
import shlex
import threading
import time
from urllib.parse import urlencode
from uuid import uuid4

import paho.mqtt.client as mqtt
import paramiko

TARGET = '192.168.100.8'
REPORTS = '/api/v1/assessment/reports'
PROJECT = 'threat-detection'
DEVICES = 150
USERS = 50
DURATION = 600
EPS = 1200
STORM_EPS = 2000
STORM_SECONDS = 6
STORM_AFTER_SECONDS = 120
RUN_PATTERN = re.compile(r'wo08-[a-f0-9]{10}')
SOURCE_GROUPS = ('threat-detection-stream', 'sentinel-host-investigation-v1')
ASSESSMENT_GROUPS = ('threat-assessment-group', 'alert-management-group')
DB_TABLES = (
    'security_reports', 'security_report_schedules', 'host_noise_rules', 'host_inventory_notes',
    'host_apt_transitions', 'sentinel_bg_daily_stats', 'sentinel_v2_events', 'mqtt_control_requests',
    'threat_assessments', 'threat_alerts', 'attack_events', 'apt_temporal_accumulations',
    'topology_snapshots', 'discovered_hosts', 'device_inventory', 'device_status_history',
    'device_binding_history', 'device_customer_mapping', 'minute_aggregations', 'ml_predictions',
    'ml_customer_stats', 'tds_overview_dirty_days', 'threat_hourly_stats', 'threat_daily_stats', 'port_daily_stats',
    'customer_notification_configs',
)


def utc() -> str:
    return datetime.now(timezone.utc).isoformat()


def literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


class Host:
    def __init__(self, account: dict):
        self.client = paramiko.SSHClient()
        self.client.load_host_keys(str(Path.home() / '.ssh' / 'known_hosts'))
        self.client.set_missing_host_key_policy(paramiko.RejectPolicy())
        self.client.connect(TARGET, username=account['ssh_user'], password=account.get('ssh_password'),
                            timeout=10, auth_timeout=10, look_for_keys=False, allow_agent=False)
        self.password = account.get('sudo_password', '')

    def run(self, cmd: str, timeout: int = 40) -> str:
        prefix = "sudo -S -p '' -- " if self.password else 'sudo -n -- '
        remote = prefix + 'sh -c ' + shlex.quote(cmd)
        stdin, stdout, stderr = self.client.exec_command(remote, timeout=timeout)
        if self.password:
            stdin.write(self.password + '\n')
            stdin.flush()
        stdin.channel.shutdown_write()
        output, diagnostic = stdout.read().decode('utf-8'), stderr.read().decode('utf-8', errors='replace')
        if stdout.channel.recv_exit_status() != 0:
            raise RuntimeError('Site probe failed: ' + diagnostic.strip().splitlines()[-1][:180] if diagnostic.strip() else 'Site probe failed')
        return output.strip()

    def sql(self, query: str, timeout: int = 100) -> str:
        cmd = 'exec psql -XAt -F "|" -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c ' + shlex.quote(query)
        return self.run('docker exec threat-detection-postgres-1 sh -c ' + shlex.quote(cmd), timeout)

    def close(self) -> None:
        self.client.close()


def request(connection, method, path, token=None, body=None, binary=False):
    headers = {'Accept': 'application/json', 'Accept-Encoding': 'identity'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    if body is not None:
        headers['Content-Type'] = 'application/json'
        body = json.dumps(body, separators=(',', ':')).encode()
    connection.request(method, path, body, headers)
    response = connection.getresponse()
    raw = response.read()
    if binary:
        return response.status, raw
    try:
        payload = json.loads(raw) if raw else None
    except ValueError:
        payload = None
    return response.status, payload


def login(connection, username, password):
    for _ in range(12):
        status, data = request(connection, 'POST', '/api/v1/auth/login', body={'username': username, 'password': password})
        if status==200 and isinstance(data,dict) and data.get('token'):
            return data['token']
        if status!=429:break
        time.sleep(1)
    raise RuntimeError(f'Acceptance login HTTP {status}')


def percentile(values, ratio=.95):
    return sorted(values)[math.ceil(len(values) * ratio)-1] if values else None


def preservation(host, limits=None):
    result = {}
    for table in ('attack_events', 'threat_assessments'):
        bound = '' if limits is None else ' WHERE id <= ' + str(int(limits[table]['maxId']))
        count, aggregate, max_id = host.sql(f'SELECT count(*),coalesce(sum(id),0),coalesce(max(id),0) FROM {table}'+bound).split('|')
        result[table] = {'count': int(count), 'idSum': int(aggregate), 'maxId': int(max_id)}
    return result


def scope_sql(run: str) -> str:
    if not RUN_PATTERN.fullmatch(run):
        raise ValueError('Invalid synthetic-run identifier')
    return "customer_id LIKE " + literal(run + '-%')


def prepare(host, api, run, evidence, user_count):
    if host.sql("SELECT count(*) FROM customers WHERE " + scope_sql(run)) != '0':
        raise RuntimeError('Synthetic scope already exists')
    customers = [f'{run}-{i}' for i in range(4)]
    tenants = [api('POST','/api/v1/tenants',{'tenantId': f'{run}-t{i}', 'name':f'WO-08 synthetic tenant {i}', 'maxCustomers': 5},201)['id'] for i in range(2)]
    evidence['tenantIds'] = tenants
    for index, customer in enumerate(customers):
        api('POST','/api/v1/customers',{'customerId': customer, 'tenantId': tenants[min(index//3,1)],
            'name':f'WO-08 synthetic customer {index}', 'email':customer+'@example.invalid', 'createAdmin':False,
            'alertEnabled':False, 'maxDevices':DEVICES//3},201)
    entries = [(f'{run}-{i:03d}', customers[i%3]) for i in range(DEVICES if user_count==USERS else 3)]
    for customer in customers[:3]:
        devices = [{'devSerial': serial, 'description':'WO-08 synthetic telemetry'} for serial, owner in entries if customer==owner]
        api('POST',f'/api/v1/customers/{customer}/devices/batch',{'devices':devices},201)
    assigned = host.sql('SELECT lower(dev_serial),customer_id FROM device_customer_mapping WHERE is_active AND unbind_time IS NULL AND '+scope_sql(run))
    actual = {tuple(line.split('|')) for line in assigned.splitlines()}
    if actual != set(entries):
        raise RuntimeError(f'Fixture requires {len(entries)} active bindings, found {len(actual)}')
    evidence['activeDeviceBindings']=len(actual)
    users = []
    for i in range(user_count + 2):
        role = 'TENANT_ADMIN' if i < user_count else ('CUSTOMER_ADMIN' if i==user_count else 'CUSTOMER_USER')
        name, password = f'{run}-u{i:02d}', 'Wo08!'+secrets.token_hex(5)
        body = {'username': name, 'password': password, 'role':role, 'tenantId':tenants[0]}
        if role!='TENANT_ADMIN':body['customerId']=customers[0]
        api('POST','/api/v1/users',body,201)
        users.append((name,password))
    return customers, tenants, entries, users


class Sentinels:
    def __init__(self, entries, with_storm=False):
        self.units = []
        self.ack = [0] * len(entries)
        for index, (serial, _) in enumerate(entries):
            client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=serial)
            accepted = threading.Event()
            def connected(_client, _data, _flags, reason, _properties, signal=accepted):
                if not reason.is_failure:
                    signal.set()
            def published(_client, _data, _id, reason, _properties, slot=index):
                if not reason.is_failure:
                    self.ack[slot] += 1
            client.on_connect = connected
            client.on_publish = published
            stress_client = with_storm and index==0
            client.max_queued_messages_set(STORM_EPS * STORM_SECONDS + 200 if stress_client else 200)
            if stress_client:
                # Permit the entire offered burst on this one connection. The broker
                # controls admission and can delay acknowledgements while applying backpressure.
                client.max_inflight_messages_set(0)
            client.connect_async(TARGET,1883,keepalive=25)
            client.loop_start()
            self.units.append((client, serial, accepted))
        if not all(unit[2].wait(8) for unit in self.units):
            self.close()
            raise RuntimeError('One or more synthetic devices could not connect to the approved broker')

    def send(self, index, sequence, kind, now, fields):
        client, serial, _ = self.units[index]
        payload = json.dumps({'v':2,'device_id':serial,'type':kind,'seq':sequence,'ts':now,'data':fields},separators=(',',':'))
        return client.publish(f'jz/{serial}/logs/{kind}',payload,qos=1,retain=False)

    def publish(self, index, sequence, kind, now, fields):
        return self.send(index,sequence,kind,now,fields).rc == mqtt.MQTT_ERR_SUCCESS

    def close(self):
        for client, _, _ in self.units:
            client.disconnect()
            client.loop_stop()


def identity(index, host=0):
    return f'02:08:01:{index:02X}:00:{host:02X}'


def attack(index, number):
    return {'src_mac':identity(index), 'src_ip':f'192.0.2.{1+index}', 'guard_ip':'198.51.100.17',
            'dst_port':10000+number%10000, 'ifindex':1, 'vlan_id':7, 'ethertype':2048, 'ip_proto':6, 'threat_level':1}


def heartbeat(index):
    return {'total_guards':1,'online_devices':12,'uptime_sec':3600,
        'devices':[{'mac':identity(index,j),'ip':f'192.0.2.{1+(index+j)%150}',
                    'vlan_id':7,'is_decoy':j==11} for j in range(12)]}


def auxiliary(index, stamp):
    src, dst = f'192.0.2.{1+index}', '198.51.100.17'
    return {
        'sniffer':{'suspect_mac':identity(index),'suspect_ip':src,'probe_ip':dst,'ifindex':1,'vlan_id':7,
                   'response_count':3,'first_seen':stamp,'last_seen':stamp},
        'threat':{'pattern_id':42,'threat_level':3,'action_taken':'log','description':'WO-08 synthetic telemetry',
                  'src_ip':src,'dst_ip':dst,'dst_port':3389,'ifindex':1,'vlan_id':7,'protocol':'tcp'},
        'policy':{'policy_id':17,'action':'drop','src_ip':src,'dst_ip':dst,'src_port':40001,'dst_port':3389,
                  'protocol':'tcp','trigger':'synthetic record','vlan_id':7},
    }


def seed_report_evidence(host, devices, run_id):
    sentinels=Sentinels(devices)
    scope=scope_sql(run_id)
    try:
        if not sentinels.publish(0,1,'heartbeat',utc(),heartbeat(0)):
            raise RuntimeError('Could not submit synthetic report heartbeat')
        wait_for_rows(host,f'SELECT count(*) FROM discovered_hosts WHERE {scope}',12)
        stamp=utc()
        sentinels.publish(0,2,'attack',stamp,attack(0,0))
        for sequence,(kind,fields) in enumerate(auxiliary(0,stamp).items(),3):
            sentinels.publish(0,sequence,kind,stamp,fields)
        wait_for_rows(host,f'SELECT count(*) FROM sentinel_v2_events WHERE {scope}',3)
        wait_for_rows(host,f'SELECT count(*) FROM attack_events WHERE {scope}',1)
    finally:sentinels.close()


def wait_for_rows(host, query, expected):
    end=time.monotonic()+75
    while time.monotonic()<end:
        if int(host.sql(query,12))>=expected:return
        time.sleep(2)
    raise RuntimeError('Synthetic report evidence did not reach PostgreSQL')


def emit(sentinels, begin, stop, evidence):
    size = len(sentinels.units)
    desired = 0
    losses = 0
    auxiliary_sent = 0
    heartbeats = 0
    for tick in range(DURATION*10):
        if stop.is_set(): break
        wake = begin + tick/10
        stop.wait(max(0, wake-time.monotonic()))
        stamp = utc()
        for _ in range(EPS//10):
            i = desired % size
            losses += not sentinels.publish(i, desired, 'attack', stamp, attack(i, desired//size))
            desired += 1
        if tick%4==0:
            index=(tick//4)%size
            heartbeats += sentinels.publish(index, tick, 'heartbeat', stamp, heartbeat(index))
        if tick%10==0:
            index=(tick//10)%size
            auxiliary_sent += sum(sentinels.publish(index, tick, kind, stamp, detail) for kind,detail in auxiliary(index,stamp).items())
    evidence.update(steadyOffered=desired,steadyClientRefused=losses,heartbeatsOffered=heartbeats,auxiliaryOffered=auxiliary_sent)


def isolated_burst(sentinels, begin, stop, evidence):
    deadline=begin+STORM_AFTER_SECONDS
    stop.wait(max(0,deadline-time.monotonic()))
    if stop.is_set():return
    submissions=[]
    start = time.monotonic()
    for tick in range(STORM_SECONDS*20):
        stop.wait(max(0,deadline+tick/20-time.monotonic()))
        if stop.is_set():break
        stamp=utc()
        for seq in range(STORM_EPS//20):
            n=tick*(STORM_EPS//20)+seq
            submissions.append(sentinels.send(0, 10_000_000+n, 'attack', stamp, attack(0,n)))
    stop.wait(max(0,deadline+STORM_SECONDS-time.monotonic()))
    accepted=[submission for submission in submissions if submission.rc==mqtt.MQTT_ERR_SUCCESS]
    evidence['burst']={'nominalEps':STORM_EPS,'durationSeconds':STORM_SECONDS,'offered':STORM_EPS*STORM_SECONDS,
                       'clientRefused':len(submissions)-len(accepted),'transportConnections':1,
                       'measuredWindowSeconds':round(time.monotonic()-start,3),
                       'deviceBrokerAckDuringWindow':sum(submission.is_published() for submission in accepted)}


def admission(host):
    doc = host.run("docker exec threat-detection-data-ingestion-1 curl -fsS --max-time 3 "
                   "'http://127.0.0.1:8080/actuator/metrics/ingestion.mqtt.rejected?tag=reason:device_rate_limit'",10)
    samples = json.loads(doc).get('measurements',[])
    return next((sample['value'] for sample in samples if sample['statistic']=='COUNT'),None)


def broker_counters(host):
    # EMQX 5.5.1 prints the counters and exits 1. Inspect its output directly.
    raw = host.run('docker exec threat-detection-emqx-1 /opt/emqx/bin/emqx ctl broker metrics | cat',20)
    names = {'messages.qos1.received','messages.delivered','messages.dropped.no_subscriber',
             'delivery.dropped.queue_full','packets.puback.received'}
    counters = {}
    for line in raw.splitlines():
        name, separator, value = line.partition(':')
        if separator and name.strip() in names and value.strip().isdigit():
            counters[name.strip()] = int(value)
    return counters


def collector_session(host):
    cli='docker exec threat-detection-emqx-1 /opt/emqx/bin/emqx ctl '
    clients=host.run(cli+"clients list | grep '^Client(data-ingestion-' | cat",20)
    connected=re.findall(r'^Client\((data-ingestion-[^,]+),.*connected=true,.*connected_at=(\d+)\)',clients,re.M)
    listeners=host.run(cli+'listeners | cat',20)
    private=re.search(r'^tcp:collector\r?\n((?: +[^\n]+\n?)+)',listeners,re.M)
    if len(connected)!=1 or not private:
        raise RuntimeError('Expected one connected collector on its dedicated listener')
    current=re.search(r'current_conn\s+:\s+(\d+)',private[1])
    shutdowns=re.search(r'shutdown_count\s+:\s+(.*)',private[1])
    if not current or int(current[1])!=1 or not shutdowns:
        raise RuntimeError('Collector listener counters are unavailable')
    client,started=connected[0]
    return {'clientId':client,'connectedAt':int(started),'listener':'tcp:collector','shutdowns':shutdowns[1].strip()}


def collector_log_counts(host, since):
    start=shlex.quote(since)
    ingress=host.run(f'docker logs --since {start} threat-detection-data-ingestion-1 2>&1 | '
        "awk '/Connecting MQTT client|MQTT reconnect attempt|MQTT subscribed successfully/ {n++} END {print n+0}'",18)
    heap=host.run(f'docker logs --since {start} threat-detection-emqx-1 2>&1 | '
        "awk '/maximum heap size reached/ {n++} END {print n+0}'",18)
    return {'subscriberConnectionLogs':int(ingress),'brokerHeapShutdownLogs':int(heap)}


def kafka_offsets(host, groups):
    group_args = ' '.join('--group '+group for group in groups)
    output = host.run('docker exec threat-detection-kafka-1 kafka-consumer-groups --bootstrap-server kafka:29092 '
                      '--describe '+group_args,30)
    offsets = {}
    for line in output.splitlines():
        fields = line.split()
        if len(fields)>=6 and fields[2].isdigit() and fields[4].isdigit():
            key = ':'.join(fields[:3])
            offsets[key] = (int(fields[3]) if fields[3].isdigit() else None, int(fields[4]))
    return offsets


def drain(host, groups, timeout):
    target = {key:end for key,(_,end) in kafka_offsets(host,groups).items() if end>0}
    if any(not any(key.startswith(group+':') for key in target) for group in groups):
        raise RuntimeError('Kafka drain probe did not find all expected active groups')
    deadline=time.monotonic()+timeout
    while True:
        current = kafka_offsets(host,groups)
        pending = {key:end-(current.get(key,(None,0))[0] or 0) for key,end in target.items()}
        pending = {key:value for key,value in pending.items() if value>0}
        if not pending or time.monotonic()>=deadline:
            return {'partitions':len(target),'pending':pending}
        time.sleep(8)


def samples(host, begin, stop, evidence, run):
    own = scope_sql(run)
    while not stop.is_set():
        elapsed = round(time.monotonic()-begin,2)
        row = {'second':elapsed,'at':utc()}
        try:
            row['persistedAttacks'] = int(host.sql('SELECT count(*) FROM attack_events WHERE '+own,20))
            row['deviceRejections'] = admission(host)
        except (RuntimeError, TimeoutError) as unavailable:
            row['ingestionProbe'] = type(unavailable).__name__
        try:
            raw=host.run("docker stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}' "
                "$(docker ps -q --filter label=com.docker.compose.project=threat-detection)",20)
            row['containers']=[line.split('|') for line in raw.splitlines()]
        except (RuntimeError, TimeoutError) as unavailable:
            row['containerProbe'] = type(unavailable).__name__
        if len(evidence)%2==0:
            try:
                lag = Counter()
                for partition,(current,end) in kafka_offsets(host,SOURCE_GROUPS).items():
                    lag[partition.rsplit(':',1)[0]]+=max(0,end-(current or 0))
                row['kafkaLag']=dict(lag)
            except (RuntimeError, TimeoutError) as unavailable:
                row['kafkaProbe'] = type(unavailable).__name__
        for service,port in (('threat-assessment',8083),('alert-management',8082),('data-ingestion',8080)):
            try:
                raw=host.run(f'docker exec threat-detection-{service}-1 curl -fsS --max-time 3 '
                             f'http://127.0.0.1:{port}/actuator/metrics/hikaricp.connections.pending',8)
                row.setdefault('hikariPending',{})[service]=json.loads(raw)['measurements'][0]['value']
            except (RuntimeError, TimeoutError, ValueError, KeyError):
                row.setdefault('hikariPending',{})[service]=None
        evidence.append(row)
        if len(evidence)%3==0:
            print(f"sampling t={elapsed:.0f}s rows={row.get('persistedAttacks','—')}",flush=True)
        stop.wait(20)


def mixed_reads(index, token, tenant, customers, reports, begin, stop):
    conn = http.client.HTTPConnection(TARGET,8888,timeout=9)
    customer = customers[1+(index%2)]
    query = '?'+urlencode({'customer_id':customer})
    endpoint = {
        'overview':'/api/v1/assessment/overview-snapshot'+query+'&hours=720',
        'triage':REPORTS+'/triage?tenant_id='+str(tenant),
        'threats':'/api/v1/assessment/assessments'+query+'&page=0&size=20',
        'host':'/api/v1/assessment/hosts/'+identity(1+index%2)+query,
        'html':f'{REPORTS}/{reports[customer]}/export'+query+'&format=html',
        'pdf':f'{REPORTS}/{reports[customer]}/export'+query+'&format=pdf',
    }
    order = ['overview','triage','threats','host','overview','triage','html','overview','triage','pdf']
    readings=[]
    stop.wait(max(0,begin-time.monotonic())+index*0.013)
    try:
        i=index
        while not stop.is_set():
            label=order[i%len(order)]
            start=time.monotonic()
            try:
                code,_=request(conn,'GET',endpoint[label],token,binary=True)
            except (OSError,http.client.HTTPException):
                code=0
                conn.close()
                conn=http.client.HTTPConnection(TARGET,8888,timeout=9)
            duration=round((time.monotonic()-start)*1000,3)
            readings.append((label,code,duration,120<=start-begin<140))
            i+=1
            stop.wait(max(0,1-(time.monotonic()-start)))
    finally:conn.close()
    return readings


def summarize_readings(rows):
    bucket=defaultdict(list)
    for path, code, ms, during_burst in rows:
        bucket[path].append((code,ms))
        if during_burst:bucket[path+'DuringBurst'].append((code,ms))
    return {key:{'count':len(values),'status':dict(Counter(code for code,_ in values)),
                'p95Ms':percentile([ms for code,ms in values if code==200])} for key,values in bucket.items()}


def final_telemetry(host, run):
    scope=scope_sql(run)
    attacks=host.sql(f"""SELECT count(*),count(DISTINCT (dev_serial, (raw_log_data->>'rawLog')::jsonb->>'seq')),
       round(coalesce(percentile_cont(0.95) WITHIN GROUP (
       ORDER BY greatest(0,extract(epoch FROM created_at-event_timestamp)))::numeric,0)*1000,2)
       FROM attack_events WHERE {scope}""",120)
    rows, distinct, delay=attacks.split('|')
    auxiliary=host.sql(f"SELECT event_type,count(*) FROM sentinel_v2_events WHERE {scope} GROUP BY 1 ORDER BY 1")
    assert RUN_PATTERN.fullmatch(run)
    unassigned=int(host.sql('SELECT count(*) FROM attack_events WHERE customer_id='+literal('unknown')+
                            ' AND lower(dev_serial) LIKE '+literal(run+'-%')))
    return {'attackRows':int(rows),'distinctAttackEvents':int(distinct),'ingestLatencyP95Ms':float(delay),
            'unassignedAttackRows':unassigned,
            'v2DetailRows':{kind:int(count) for kind,count in (line.split('|') for line in auxiliary.splitlines())},
            'observedHosts':int(host.sql(f'SELECT count(*) FROM discovered_hosts WHERE {scope}'))}


def publisher_delivery(host, run):
    scope=scope_sql(run)
    offender=literal(run+'-000')
    first=STORM_AFTER_SECONDS*EPS
    end=first+STORM_SECONDS*EPS
    result=host.sql(f"""WITH delivered AS (
        SELECT dev_serial, ((raw_log_data->>'rawLog')::jsonb->>'seq')::bigint AS seq
        FROM attack_events WHERE {scope}
    ) SELECT count(DISTINCT (dev_serial,seq)) FILTER (WHERE dev_serial<>{offender}),
         count(DISTINCT (dev_serial,seq)) FILTER (WHERE dev_serial<>{offender} AND seq>={first} AND seq<{end}),
         count(DISTINCT seq) FILTER (WHERE dev_serial={offender} AND seq>=10000000)
    FROM delivered""",100)
    regular, during, burst=map(int,result.split('|'))
    return {'regularExpected':DURATION*EPS*(DEVICES-1)//DEVICES,'regularPersisted':regular,
            'regularDuringBurstExpected':STORM_SECONDS*EPS*(DEVICES-1)//DEVICES,
            'regularDuringBurstPersisted':during,'burstPersistedAfterDrain':burst}


def cleanup(host, run):
    scope=scope_sql(run)
    exists=host.sql("SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema='public' AND column_name='customer_id'")
    tables=[table for table in DB_TABLES if table in exists.splitlines()]
    device_columns = {'attack_events':'dev_serial','sentinel_v2_events':'dev_serial','device_status_history':'dev_serial',
                      'device_customer_mapping':'dev_serial','discovered_hosts':'device_id',
                      'topology_snapshots':'device_id','device_inventory':'device_id'}
    predicates = {table:scope for table in tables}
    for table,column in device_columns.items():
        if table in predicates:
            predicates[table] += f' OR lower({column}) LIKE '+literal(run+'-%')
    username='username LIKE '+literal(run+'-u%')
    tenant='tenant_id IN ('+','.join(literal(f'{run}-t{i}') for i in range(2))+')'
    alerts="tds_report_alert_customer(metadata) LIKE "+literal(run+'-%')
    for _ in range(2):
        statements=[f'DELETE FROM {table} WHERE {predicates[table]}' for table in tables]
        host.sql('BEGIN; DELETE FROM alerts WHERE '+alerts+'; '+'; '.join(statements)+'; COMMIT;',300)
        time.sleep(8)
    host.sql(f"BEGIN; DELETE FROM auth_users WHERE {username}; DELETE FROM customers WHERE {scope}; DELETE FROM tenants WHERE {tenant}; COMMIT;",90)
    checks={table:int(host.sql(f'SELECT count(*) FROM {table} WHERE {predicates[table]}')) for table in tables}
    for label,predicate in (('alerts',alerts),('auth_users',username),('customers',scope),('tenants',tenant)):
        checks[label]=int(host.sql(f'SELECT count(*) FROM {label} WHERE {predicate}'))
    return checks


def exercise_reports(api, customers, tenants, tokens, output, evidence):
    rows={}
    today=utc()[:10]
    for position,customer in enumerate(customers[:3]):
        query='?'+urlencode({'customer_id':customer})
        body={'kind':('WEEKLY','MONTHLY','CUSTOM')[position],'locale':'zh-CN'}
        if position==2:body.update(start=today,end=today)
        rows[customer]=api('POST',REPORTS+query,body,201)['id']
    target=customers[0]
    query='?'+urlencode({'customer_id':target})
    host_review=api('POST',REPORTS+query,{'kind':'HOST','locale':'zh-CN','mac':identity(0)},201)['id']
    docs={}
    for kind, identifier in list(enumerate(rows.values()))+[(3,host_review)]:
        scope=customers[min(kind,2)] if kind!=3 else target
        scoped='?'+urlencode({'customer_id':scope})
        detail=api('GET',f'{REPORTS}/{identifier}'+scoped)
        docs[str(kind)]={'id':identifier,'template':not detail.get('narrative'),'sectionCount':len(detail['document']['sections'])}
        if kind==3:docs[str(kind)]['timelineRows']=len(detail['document']['sections'][-1]['rows'])
        for fmt, signature in (('pdf',b'%PDF-'),('html',b'<!doctype html>')):
            payload=api('GET',f'{REPORTS}/{identifier}/export'+scoped+'&format='+fmt,binary=True)
            if not payload.startswith(signature):raise RuntimeError(f'{fmt} report signature mismatch')
            (output/f'synthetic-report-{kind}.{fmt}').write_bytes(payload)
    triage=api('GET',REPORTS+'/triage?tenant_id='+str(tenants[0]),token=tokens[0])
    if {item.get('customer_id',item.get('customerId')) for item in triage}!=set(customers[:3]):
        raise RuntimeError('Tenant triage returned an unexpected customer set')
    api('GET',REPORTS+'/triage?tenant_id='+str(tenants[1]),expected=403,token=tokens[-1])
    api('GET',REPORTS+'/triage?tenant_id='+str(tenants[0]),expected=403,token=tokens[-2])
    api('GET',REPORTS+'?customer_id='+customers[3],expected=403,token=tokens[0])
    evidence['reportSmoke']=docs
    evidence['rbac']={'tenantTriageRows':len(triage),'customerRolesTriageHttp':403,'crossTenantReportsHttp':403}
    return rows


RECEIVER = '''
from http.server import BaseHTTPRequestHandler, HTTPServer
import json, pathlib, sys
directory=pathlib.Path(sys.argv[1])
customer=sys.argv[2]
class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        length=int(self.headers.get("Content-Length","0"))
        if self.path!="/wo08-report" or length<1 or length>16000:
            self.send_error(404)
            return
        body=json.loads(self.rfile.read(length))
        if body.get("customerId")!=customer or body.get("type")!="security_report":
            self.send_error(403)
            return
        record={"reportId":body.get("reportId"),"kind":body.get("reportKind"),
                "sameIdempotencyKey":self.headers.get("Idempotency-Key")==body.get("reportId")}
        with (directory/"receipts.jsonl").open("a") as receipt:receipt.write(json.dumps(record)+"\\n")
        self.send_response(204)
        self.end_headers()
    def log_message(self,*_):pass
with HTTPServer((sys.argv[3],0),Handler) as server:
    (directory/"port").write_text(str(server.server_port))
    server.serve_forever()
'''


def exercise_webhook(host, api, customer, evidence):
    directory=host.run('mktemp -d /tmp/tds-wo08-hook.XXXXXXXXXX',10)
    if not re.fullmatch(r'/tmp/tds-wo08-hook\.[a-zA-Z0-9]{10}',directory):
        raise RuntimeError('Unexpected temporary receiver path')
    escaped=shlex.quote(directory)
    remote=f'''set -eu
dir={escaped}
bridge=$(docker inspect threat-detection-alert-management-1 --format '{{{{range .NetworkSettings.Networks}}}}{{{{println .Gateway}}}}{{{{end}}}}' | head -n1)
printf '%s' {shlex.quote(RECEIVER)} > "$dir/receiver.py"
nohup python3 "$dir/receiver.py" "$dir" {shlex.quote(customer)} "$bridge" </dev/null > "$dir/receiver.log" 2>&1 &
echo "$!" > "$dir/pid"
for attempt in 1 2 3 4 5; do
    if test -s "$dir/port"; then printf '%s:%s\\n' "$bridge" "$(cat "$dir/port")"; exit 0; fi
    sleep 1
done
exit 1
'''
    try:
        endpoint=host.run(remote,12)
        if not re.fullmatch(r'(?:[0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}',endpoint):
            raise RuntimeError('Receiver did not bind the local Compose bridge')
        api('PUT',f'/api/v1/customers/{customer}/notification-config',
            {'emailEnabled':False,'emailRecipients':[],'webhookEnabled':True,'webhookUrl':f'http://{endpoint}/wo08-report'})
        cadences = {'WEEKLY','MONTHLY'}
        for cadence in sorted(cadences):
            api('PUT',f'{REPORTS}/schedules/{cadence}?customer_id='+customer,
                {'enabled':True,'notify':True,'locale':'zh-CN'},204)
        host.sql(f"UPDATE security_report_schedules SET next_run_at=now()-interval '1 minute' "
                 f"WHERE customer_id={literal(customer)} AND cadence IN ('WEEKLY','MONTHLY')")
        end=time.monotonic()+100
        while time.monotonic()<end:
            rows=host.sql(f"SELECT kind,id,delivery_state FROM security_reports WHERE customer_id={literal(customer)} "
                          "AND schedule_id IS NOT NULL AND kind IN ('WEEKLY','MONTHLY') ORDER BY created_at")
            reports={kind:(identifier,state) for kind,identifier,state in (line.split('|') for line in rows.splitlines())}
            if any(state in {'FAILED','UNCONFIGURED'} for _,state in reports.values()):
                raise RuntimeError('A scheduled report webhook did not complete successfully')
            if set(reports)==cadences and all(state=='SENT' for _,state in reports.values()):
                output=host.run(f'test ! -s {escaped}/receipts.jsonl || cat {escaped}/receipts.jsonl',8)
                docs=[json.loads(line) for line in output.splitlines()]
                if not all(any(row['reportId']==identifier and row['kind']==kind and row['sameIdempotencyKey']
                               for row in docs) for kind,(identifier,_) in reports.items()):
                    raise RuntimeError('Receiver did not confirm the report delivery identifiers')
                evidence['webhook']={'reportId':reports['WEEKLY'][0],'deliveryState':'SENT','receipts':docs,
                                     'reportsByCadence':{kind:identifier for kind,(identifier,_) in reports.items()}}
                return
            time.sleep(3)
        raise RuntimeError('Scheduled report did not reach the local receiver in time')
    finally:
        host.run(f'''set -eu
dir={escaped}
if test -s "$dir/pid"; then
    pid=$(cat "$dir/pid")
    if [ -r "/proc/$pid/cmdline" ] && tr '\\0' '\\n' < "/proc/$pid/cmdline" | grep -Fxq "$dir/receiver.py"; then
        kill "$pid" || true
    fi
fi
rm -f -- "$dir/pid" "$dir/port" "$dir/receiver.py" "$dir/receiver.log" "$dir/receipts.jsonl"
rmdir "$dir"
''',12)


def run(args):
    document=json.loads(args.credentials.read_text(encoding='utf-8-sig'))
    account=document['threat_platform']
    if account.get('ssh_host') not in {TARGET,'192.168.2.195'}:
        raise RuntimeError('Credentials do not describe the approved test installation')
    args.output.mkdir(parents=True,exist_ok=True)
    host=Host(account)
    connection=http.client.HTTPConnection(TARGET,8888,timeout=20)
    admin=None
    run_id=args.cleanup or 'wo08-'+uuid4().hex[:10]
    evidence={'target':TARGET,'scope':run_id,'at':utc(),'mode':'smoke' if args.smoke else 'acceptance'}
    output=args.output/(run_id+'.json')
    dirty=False
    sentinel=None
    def save():
        output.write_text(json.dumps(evidence,indent=2,ensure_ascii=False),encoding='utf-8')
    def api(method,path,body=None,expected=200,token=None,binary=False):
        code,data=request(connection,method,path,admin if token is None else token,body,binary)
        if code!=expected:
            error=data.get('error') if isinstance(data,dict) else None
            raise RuntimeError(f'{method} {path.split("?")[0]} gave HTTP {code}, expected {expected} ({error or "no code"})')
        return data
    try:
        if host.run('cat /opt/threat-detection-system/VERSION',10)!='4.0.2':
            raise RuntimeError('Expected deployed 4.0.2 before synthetic writes')
        if args.cleanup:
            evidence['cleanup']=cleanup(host,run_id)
            return int(any(evidence['cleanup'].values()))
        evidence['originalRows']=preservation(host)
        admin=login(connection,account['admin_username'],account['admin_password'])
        dirty=True
        save()
        users = 2 if args.smoke else USERS
        customers, tenants, devices, accounts=prepare(host,api,run_id,evidence,users)
        with ThreadPoolExecutor(max_workers=4) as pool:
            def connect_user(user):
                conn=http.client.HTTPConnection(TARGET,8888,timeout=15)
                try:return login(conn,*user)
                finally:conn.close()
            tokens=list(pool.map(connect_user,accounts))
        evidence.update(devices=len(devices),users=users,customers=customers)
        seed_report_evidence(host,devices,run_id)
        report_ids=exercise_reports(api,customers,tenants,tokens,args.output,evidence)
        if evidence['reportSmoke']['3']['timelineRows']<4:
            raise RuntimeError('Host report did not include the expected storyline evidence')
        exercise_webhook(host,api,customers[0],evidence)
        save()
        if args.smoke:
            return 0

        sentinel=Sentinels(devices,with_storm=True)
        evidence['collectorBefore']=collector_session(host)
        evidence['brokerBefore']=broker_counters(host)
        stop=threading.Event()
        begin=time.monotonic()+2
        evidence['trafficStarted']=utc()
        print(f'fixed workload started: {len(devices)} devices, {users} readers, {DURATION}s',flush=True)
        save()
        observed=[]
        with ThreadPoolExecutor(max_workers=USERS+3) as pool:
            readers=[pool.submit(mixed_reads,i,token,tenants[0],customers,report_ids,begin,stop) for i,token in enumerate(tokens[:USERS])]
            writer=pool.submit(emit,sentinel,begin,stop,evidence)
            burst=pool.submit(isolated_burst,sentinel,begin,stop,evidence)
            observer=pool.submit(samples,host,begin,stop,observed,run_id)
            try:
                writer.result(timeout=DURATION+25)
                burst.result(timeout=12)
            finally:stop.set()
            evidence['httpReads']=summarize_readings([row for reader in readers for row in reader.result()])
            observer.result(timeout=65)
        evidence.update(trafficEnded=utc(),brokerAcknowledged=sum(sentinel.ack),samples=observed)
        sentinel.close()
        sentinel=None
        evidence['collectorAfter']=collector_session(host)
        evidence['collectorLogs']=collector_log_counts(host,evidence['trafficStarted'])
        evidence['brokerAfter']=broker_counters(host)
        evidence['sourceDrain']=drain(host,SOURCE_GROUPS,210)
        evidence['assessmentDrain']=drain(host,ASSESSMENT_GROUPS,100)
        evidence['telemetry']=final_telemetry(host,run_id)
        evidence['publisherDelivery']=publisher_delivery(host,run_id)
        if evidence['sourceDrain']['pending'] or evidence['assessmentDrain']['pending']:
            raise RuntimeError('Kafka consumers did not reach the captured end offsets')
        return 0
    except Exception as error:
        evidence['failure']=str(error)[:320]
        raise
    finally:
        if sentinel:sentinel.close()
        try:
            if dirty:
                evidence['cleanup']=cleanup(host,run_id)
                evidence['originalRowsPreserved']=preservation(host,evidence['originalRows'])==evidence['originalRows']
                if any(evidence['cleanup'].values()) or not evidence['originalRowsPreserved']:
                    raise RuntimeError('PostgreSQL cleanup or preserved-range assertion failed')
        finally:
            evidence['finished']=utc()
            save()
            print(output)
            connection.close()
            host.close()


def main():
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--credentials',type=Path,required=True)
    cli.add_argument('--output',type=Path,required=True)
    modes=cli.add_mutually_exclusive_group(required=True)
    modes.add_argument('--smoke',action='store_true',help='Report and RBAC checks without the scaled workload')
    modes.add_argument('--execute-acceptance',action='store_true',help='Run the fixed ten-minute acceptance workload')
    modes.add_argument('--cleanup',help='Remove only an explicitly identified synthetic run')
    args=cli.parse_args()
    if args.cleanup and not RUN_PATTERN.fullmatch(args.cleanup):cli.error('Invalid synthetic run identifier')
    return run(args)


if __name__=='__main__':
    raise SystemExit(main())
