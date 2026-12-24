'use strict';

const assert = require('assert');
const http = require('http');

const {
  encodeDnsName,
  buildMdnsQuery,
  parseMdnsPacket,
  probeProPresenterEndpoint,
  autoDetectProPresenter,
} = require('../pro7Discovery');

function buildMockMdnsResponse() {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(0x8400, 2); // standard response, authoritative
  header.writeUInt16BE(0, 4); // QDCOUNT
  header.writeUInt16BE(1, 6); // ANCOUNT (PTR)
  header.writeUInt16BE(0, 8); // NSCOUNT
  header.writeUInt16BE(2, 10); // ARCOUNT (SRV + A)

  const serviceNameOffset = 12;
  const serviceName = encodeDnsName('_pro7remote._tcp.local');
  const ptrHeader = Buffer.alloc(10);
  ptrHeader.writeUInt16BE(12, 0); // PTR
  ptrHeader.writeUInt16BE(1, 2); // IN
  ptrHeader.writeUInt32BE(120, 4); // TTL

  const instanceNameOffset = serviceNameOffset + serviceName.length + 10;
  const instanceLabel = Buffer.from('Booth-PC._pro7remote._tcp.local', 'utf8');
  // Encode instance name with compression pointer back to serviceNameOffset
  const firstLabel = Buffer.from('Booth-PC', 'utf8');
  const instanceCompressed = Buffer.concat([
    Buffer.from([firstLabel.length]),
    firstLabel,
    Buffer.from([0xc0, serviceNameOffset]),
  ]);
  ptrHeader.writeUInt16BE(instanceCompressed.length, 8);

  // SRV record pointing to instanceNameOffset
  const srvOwnerPtr = Buffer.from([0xc0, instanceNameOffset]);
  const targetNameOffset =
    instanceNameOffset + instanceCompressed.length + 2 + 10 + 6;
  const hostName = encodeDnsName('booth-pc.local');
  const srvRdata = Buffer.alloc(6);
  srvRdata.writeUInt16BE(0, 0); // priority
  srvRdata.writeUInt16BE(0, 2); // weight
  srvRdata.writeUInt16BE(50001, 4); // port
  const srvFullRdata = Buffer.concat([srvRdata, hostName]);

  const srvHeader = Buffer.alloc(10);
  srvHeader.writeUInt16BE(33, 0); // SRV
  srvHeader.writeUInt16BE(1, 2); // IN
  srvHeader.writeUInt32BE(120, 4);
  srvHeader.writeUInt16BE(srvFullRdata.length, 8);

  // A record for booth-pc.local -> 192.168.1.77
  const aOwnerPtr = Buffer.from([0xc0, targetNameOffset]);
  const aHeader = Buffer.alloc(10);
  aHeader.writeUInt16BE(1, 0); // A
  aHeader.writeUInt16BE(1, 2); // IN
  aHeader.writeUInt32BE(120, 4);
  aHeader.writeUInt16BE(4, 8);
  const aRdata = Buffer.from([192, 168, 1, 77]);

  assert.ok(instanceLabel.length > 0);
  return Buffer.concat([
    header,
    serviceName,
    ptrHeader,
    instanceCompressed,
    srvOwnerPtr,
    srvHeader,
    srvFullRdata,
    aOwnerPtr,
    aHeader,
    aRdata,
  ]);
}

(async () => {
  console.log('1. Testing mDNS query builder and compressed response parser...');
  const query = buildMdnsQuery(['_pro7remote._tcp.local']);
  assert.strictEqual(query.readUInt16BE(4), 1);

  const mockPacket = buildMockMdnsResponse();
  const parsed = parseMdnsPacket(mockPacket);
  assert.strictEqual(parsed.ptr.length, 1);
  assert.strictEqual(parsed.ptr[0].target, 'Booth-PC._pro7remote._tcp.local');
  assert.strictEqual(parsed.srv.length, 1);
  assert.strictEqual(parsed.srv[0].port, 50001);
  assert.strictEqual(parsed.srv[0].target, 'booth-pc.local');
  assert.strictEqual(parsed.a.length, 1);
  assert.strictEqual(parsed.a[0].ip, '192.168.1.77');

  console.log('2. Testing probeProPresenterEndpoint against mock Pro7 server...');
  const pro7Server = http.createServer((req, res) => {
    if (req.url === '/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          name: 'ProPresenter',
          host_description: 'Booth PC',
          os_version: 'Windows 11',
          api_version: 'v1',
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  console.log('3. Testing rejection of non-ProPresenter HTTP server...');
  const otherServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>Not ProPresenter</body></html>');
  });

  await new Promise((r) => pro7Server.listen(0, '127.0.0.1', r));
  await new Promise((r) => otherServer.listen(0, '127.0.0.1', r));

  try {
    const pro7Port = pro7Server.address().port;
    const otherPort = otherServer.address().port;

    const hit = await probeProPresenterEndpoint('127.0.0.1', pro7Port, 900, 'test');
    assert.ok(hit && hit.ok, 'Mock Pro7 server should be detected');
    assert.strictEqual(hit.host, '127.0.0.1');
    assert.strictEqual(hit.port, pro7Port);
    assert.strictEqual(hit.hostDescription, 'Booth PC');

    const miss = await probeProPresenterEndpoint('127.0.0.1', otherPort, 900, 'test');
    assert.strictEqual(miss, null, 'Non-ProPresenter server must be rejected');

    console.log('4. Testing autoDetectProPresenter finding mock server on ephemeral port...');
    const detected = await autoDetectProPresenter({
      currentHost: '127.0.0.1',
      currentPort: pro7Port,
      timeoutMs: 300,
    });
    assert.strictEqual(detected.ok, true);
    assert.ok(
      detected.matches.some((m) => m.host === '127.0.0.1' && m.port === pro7Port),
      'autoDetectProPresenter should include mock server match'
    );
  } finally {
    pro7Server.close();
    otherServer.close();
  }

  console.log('ALL DISCOVERY TESTS PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
