'use strict';

const dgram = require('dgram');
const http = require('http');
const { execFile } = require('child_process');

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;

const PRO7_MDNS_SERVICES = [
  '_pro7remote._tcp.local',
  '_propresenter._tcp.local',
  '_pro7._tcp.local',
  '_services._dns-sd._udp.local',
];

const COMMON_PRO7_PORTS = [1025, 50001, 50000, 52124, 59516, 49152];

function execFileAsync(command, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { windowsHide: true, timeout: timeoutMs },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: (stdout || '').trim(),
          stderr: (stderr || '').trim(),
        });
      }
    );
  });
}

function httpGetRaw(host, port, apiPath, timeoutMs = 900) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: host,
        port: Number(port),
        path: apiPath,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          if (body.length < 65536) {
            body += chunk;
          }
        });
        res.on('end', () => {
          resolve({
            ok: true,
            status: res.statusCode,
            headers: res.headers || {},
            body,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 0, headers: {}, body: '' });
    });

    req.on('error', () => {
      resolve({ ok: false, status: 0, headers: {}, body: '' });
    });

    req.end();
  });
}

/**
 * Probes a candidate host:port to confirm it is actually a ProPresenter 7 REST API endpoint.
 */
async function probeProPresenterEndpoint(host, port, timeoutMs = 900, source = 'probe') {
  const numericPort = Number(port);
  if (!host || !Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    return null;
  }

  // Primary fingerprint: GET /version returns ProPresenter metadata JSON
  const verRes = await httpGetRaw(host, numericPort, '/version', timeoutMs);
  if (verRes.ok && verRes.status === 200 && verRes.body) {
    try {
      const data = JSON.parse(verRes.body);
      const hasPro7Shape =
        data &&
        typeof data === 'object' &&
        (typeof data.host_description === 'string' ||
          typeof data.os_version === 'string' ||
          typeof data.api_version === 'string' ||
          (typeof data.name === 'string' && /propresenter/i.test(data.name)));
      if (hasPro7Shape) {
        return {
          host,
          port: numericPort,
          ok: true,
          name: data.name || 'ProPresenter',
          hostDescription: data.host_description || '',
          apiVersion: data.api_version || '',
          source,
        };
      }
    } catch {
      // fall through to /v1/presentation/focused check
    }
  }

  // Secondary fingerprint: GET /v1/presentation/focused
  const focusRes = await httpGetRaw(host, numericPort, '/v1/presentation/focused', timeoutMs);
  if (focusRes.ok && (focusRes.status === 200 || focusRes.status === 204)) {
    const serverHeader = String(focusRes.headers.server || '');
    const contentType = String(focusRes.headers['content-type'] || '');
    if (/propresenter|renewed/i.test(serverHeader)) {
      return {
        host,
        port: numericPort,
        ok: true,
        name: 'ProPresenter',
        hostDescription: '',
        apiVersion: 'v1',
        source,
      };
    }
    if (contentType.includes('application/json') && focusRes.body) {
      try {
        const data = JSON.parse(focusRes.body);
        if (
          data &&
          typeof data === 'object' &&
          ('id' in data || 'presentation' in data || Object.keys(data).length === 0)
        ) {
          return {
            host,
            port: numericPort,
            ok: true,
            name: 'ProPresenter',
            hostDescription: '',
            apiVersion: 'v1',
            source,
          };
        }
      } catch {
        return null;
      }
    }
  }

  return null;
}

/**
 * Tier 1: Inspects listening TCP ports owned by the local ProPresenter process.
 */
async function getLocalProPresenterPorts() {
  if (process.platform === 'win32') {
    const script =
      '$pids = (Get-Process -Name "ProPresenter" -ErrorAction SilentlyContinue).Id; ' +
      'if ($pids) { Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ' +
      'Where-Object { $pids -contains $_.OwningProcess } | ' +
      'Select-Object -ExpandProperty LocalPort -Unique }';
    const res = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], 5000);
    if (!res.ok || !res.stdout) {
      return [];
    }
    return res.stdout
      .split(/\r?\n/)
      .map((line) => parseInt(line.trim(), 10))
      .filter((p) => Number.isInteger(p) && p > 0 && p <= 65535);
  }

  if (process.platform === 'darwin') {
    const res = await execFileAsync(
      'lsof',
      ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-c', 'ProPresenter'],
      4000
    );
    if (!res.ok || !res.stdout) {
      return [];
    }
    const ports = new Set();
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.match(/:(\d+)\s+\(LISTEN\)/);
      if (m) {
        const port = parseInt(m[1], 10);
        if (port > 0 && port <= 65535) {
          ports.add(port);
        }
      }
    }
    return Array.from(ports);
  }

  return [];
}

/**
 * Encodes a domain name into DNS wire-format labels.
 */
function encodeDnsName(name) {
  const parts = String(name || '')
    .split('.')
    .filter(Boolean);
  const buffers = [];
  for (const part of parts) {
    const label = Buffer.from(part, 'utf8');
    const lenBuf = Buffer.from([label.length]);
    buffers.push(lenBuf, label);
  }
  buffers.push(Buffer.from([0]));
  return Buffer.concat(buffers);
}

/**
 * Builds an RFC 6762 mDNS PTR query packet for one or more service names.
 */
function buildMdnsQuery(serviceNames = PRO7_MDNS_SERVICES) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // Transaction ID (0 for mDNS)
  header.writeUInt16BE(0, 2); // Standard query flags
  header.writeUInt16BE(serviceNames.length, 4); // QDCOUNT
  header.writeUInt16BE(0, 6); // ANCOUNT
  header.writeUInt16BE(0, 8); // NSCOUNT
  header.writeUInt16BE(0, 10); // ARCOUNT

  const questions = serviceNames.map((svc) => {
    const nameBuf = encodeDnsName(svc);
    const meta = Buffer.alloc(4);
    meta.writeUInt16BE(12, 0); // QTYPE = PTR
    meta.writeUInt16BE(1, 2); // QCLASS = IN (0x0001)
    return Buffer.concat([nameBuf, meta]);
  });

  return Buffer.concat([header, ...questions]);
}

/**
 * Decodes a DNS name starting at offset, supporting pointer compression (0xC0).
 */
function readDnsName(buf, startOffset) {
  const labels = [];
  let offset = startOffset;
  let endOffset = -1;
  let jumps = 0;

  while (offset < buf.length && jumps < 32) {
    const len = buf[offset];
    if (len === 0) {
      if (endOffset === -1) {
        endOffset = offset + 1;
      }
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) {
        break;
      }
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1];
      if (endOffset === -1) {
        endOffset = offset + 2;
      }
      offset = ptr;
      jumps += 1;
      continue;
    }
    offset += 1;
    if (offset + len > buf.length) {
      break;
    }
    labels.push(buf.slice(offset, offset + len).toString('utf8'));
    offset += len;
  }

  return {
    name: labels.join('.'),
    nextOffset: endOffset === -1 ? offset : endOffset,
  };
}

/**
 * Parses an mDNS/DNS response packet, extracting PTR, SRV, and A records.
 */
function parseMdnsPacket(buf) {
  const records = { ptr: [], srv: [], a: [] };
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return records;
  }

  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);
  let offset = 12;

  for (let i = 0; i < qdCount; i += 1) {
    if (offset >= buf.length) return records;
    const q = readDnsName(buf, offset);
    offset = q.nextOffset + 4;
  }

  const totalRr = anCount + nsCount + arCount;
  for (let i = 0; i < totalRr; i += 1) {
    if (offset >= buf.length) break;
    const nameInfo = readDnsName(buf, offset);
    offset = nameInfo.nextOffset;
    if (offset + 10 > buf.length) break;

    const type = buf.readUInt16BE(offset);
    const rdLength = buf.readUInt16BE(offset + 8);
    const rdataStart = offset + 10;
    const rdataEnd = rdataStart + rdLength;
    if (rdataEnd > buf.length) break;

    if (type === 12) {
      // PTR
      const ptrTarget = readDnsName(buf, rdataStart).name;
      if (ptrTarget) {
        records.ptr.push({ name: nameInfo.name, target: ptrTarget });
      }
    } else if (type === 33 && rdLength >= 7) {
      // SRV
      const port = buf.readUInt16BE(rdataStart + 4);
      const target = readDnsName(buf, rdataStart + 6).name;
      if (port > 0 && target) {
        records.srv.push({ name: nameInfo.name, port, target });
      }
    } else if (type === 1 && rdLength === 4) {
      // A (IPv4)
      const ip = [
        buf[rdataStart],
        buf[rdataStart + 1],
        buf[rdataStart + 2],
        buf[rdataStart + 3],
      ].join('.');
      records.a.push({ name: nameInfo.name, ip });
    }

    offset = rdataEnd;
  }

  return records;
}

/**
 * Tier 2: Discovers ProPresenter instances on the local LAN using pure-JS mDNS.
 */
function discoverMdnsCandidates(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const candidates = new Map();
    const srvByName = new Map();
    const ipByHost = new Map();
    let settled = false;
    let socket;

    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        if (socket) socket.close();
      } catch {
        // ignore close errors
      }
      // Cross-link any SRV + A records that arrived in separate packets
      for (const srv of srvByName.values()) {
        const ip = ipByHost.get(srv.target.toLowerCase()) || srv.fromIp;
        if (ip && srv.port > 0) {
          const key = `${ip}:${srv.port}`;
          if (!candidates.has(key)) {
            candidates.set(key, {
              host: ip,
              port: srv.port,
              instanceName: srv.name,
            });
          }
        }
      }
      resolve(Array.from(candidates.values()));
    };

    const timer = setTimeout(finish, timeoutMs);
    if (timer.unref) timer.unref();

    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      clearTimeout(timer);
      finish();
      return;
    }

    socket.on('error', () => {
      clearTimeout(timer);
      finish();
    });

    socket.on('message', (msg, rinfo) => {
      const parsed = parseMdnsPacket(msg);
      for (const aRec of parsed.a) {
        ipByHost.set(aRec.name.toLowerCase(), aRec.ip);
      }
      for (const srvRec of parsed.srv) {
        const lowerName = srvRec.name.toLowerCase();
        const isPro7 =
          lowerName.includes('propresenter') ||
          lowerName.includes('_pro7') ||
          lowerName.includes('renewed');
        if (!isPro7) continue;

        srvByName.set(lowerName, {
          name: srvRec.name,
          port: srvRec.port,
          target: srvRec.target,
          fromIp: rinfo.address,
        });
      }
    });

    socket.bind(0, () => {
      try {
        socket.setMulticastTTL(255);
      } catch {
        // ignore if unsupported
      }
      try {
        socket.addMembership(MDNS_ADDR);
      } catch {
        // multicast membership may fail on restricted interfaces; still send unicast-receive query
      }
      try {
        const query = buildMdnsQuery(PRO7_MDNS_SERVICES);
        socket.send(query, 0, query.length, MDNS_PORT, MDNS_ADDR, () => {
          // wait for responses until timeout
        });
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  });
}

function dedupeMatches(matches) {
  const byKey = new Map();
  for (const m of matches) {
    if (!m || !m.ok) continue;
    const key = `${m.host}:${m.port}`;
    if (!byKey.has(key)) {
      byKey.set(key, m);
    }
  }
  return Array.from(byKey.values()).sort((a, b) => {
    const aLocal = a.host === '127.0.0.1' || a.host === 'localhost';
    const bLocal = b.host === '127.0.0.1' || b.host === 'localhost';
    if (aLocal !== bLocal) return aLocal ? -1 : 1;
    return a.port - b.port;
  });
}

/**
 * 3-tier ProPresenter 7 auto-detection:
 * 1) Local ProPresenter process listening TCP ports
 * 2) Pure-JS mDNS / Bonjour LAN discovery
 * 3) Common localhost port fallback (plus current host/port if non-local)
 */
async function autoDetectProPresenter({
  currentHost = '127.0.0.1',
  currentPort = 1025,
  timeoutMs = 2000,
} = {}) {
  const matches = [];

  // Tier 1: Local process listening ports (fast & finds custom/random ports)
  const localPorts = await getLocalProPresenterPorts();
  if (localPorts.length > 0) {
    const localResults = await Promise.all(
      localPorts.map((port) => probeProPresenterEndpoint('127.0.0.1', port, 900, 'local-process'))
    );
    matches.push(...localResults.filter(Boolean));
  }

  // Tier 2 (mDNS LAN) and Tier 3 (common localhost ports) in parallel
  const fallbackPorts = Array.from(
    new Set([Number(currentPort), ...COMMON_PRO7_PORTS].filter((p) => Number.isInteger(p) && p > 0 && p <= 65535))
  );
  const checkedLocalPorts = new Set(localPorts);
  const fallbackTargets = fallbackPorts
    .filter((p) => !checkedLocalPorts.has(p))
    .map((port) => ({ host: '127.0.0.1', port, source: 'common-port' }));

  const trimmedHost = String(currentHost || '').trim();
  if (
    trimmedHost &&
    trimmedHost !== '127.0.0.1' &&
    trimmedHost !== 'localhost' &&
    Number(currentPort) > 0
  ) {
    fallbackTargets.push({ host: trimmedHost, port: Number(currentPort), source: 'current-host' });
  }

  const [mdnsCandidates, fallbackResults] = await Promise.all([
    discoverMdnsCandidates(timeoutMs),
    Promise.all(
      fallbackTargets.map((t) => probeProPresenterEndpoint(t.host, t.port, 800, t.source))
    ),
  ]);

  matches.push(...fallbackResults.filter(Boolean));

  if (mdnsCandidates.length > 0) {
    const mdnsResults = await Promise.all(
      mdnsCandidates.map((c) => probeProPresenterEndpoint(c.host, c.port, 1000, 'mdns'))
    );
    matches.push(...mdnsResults.filter(Boolean));
  }

  const unique = dedupeMatches(matches);
  return {
    ok: unique.length > 0,
    matches: unique,
    preferred: unique[0] || null,
  };
}

module.exports = {
  PRO7_MDNS_SERVICES,
  COMMON_PRO7_PORTS,
  encodeDnsName,
  buildMdnsQuery,
  parseMdnsPacket,
  probeProPresenterEndpoint,
  getLocalProPresenterPorts,
  discoverMdnsCandidates,
  autoDetectProPresenter,
};
