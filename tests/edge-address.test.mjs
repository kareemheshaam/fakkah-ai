import assert from 'node:assert/strict'
import { test } from 'node:test'
import { edgeAddressHeader, edgeAddressProof, setEdgeAddressProof } from '../apps/newapi-staging/src/edge-address.ts'

const origin = 'https://gateway.example.test'
const key = 'fixture-only-not-a-service-secret'

test('edge proof is compatible with the Go verifier and distinguishes clients', async () => {
  const now = 1797384000000
  const fixture = '1797384000 2001:DB8::1 b84b3aec78cd3acccceb7073b257bb51d346a43525f421c72e1005c665955fc2'
  assert.equal(await edgeAddressProof(key, '2001:DB8::1', now), fixture)
  assert.notEqual(await edgeAddressProof(key, '2001:DB8::2', now), fixture)
  assert.match(await edgeAddressProof(key, '192.0.2.10', now), /^1797384000 192\.0\.2\.10 [0-9a-f]{64}$/)
})

test('only the edge client address is signed; an inbound proof is always removed', async () => {
  for (const [ip, cf, host, accepted] of [
    ['192.0.2.10', {}, origin, true],
    ['2001:db8::2', {}, origin, true],
    ['192.0.2.10', undefined, origin, false],
    ['192.0.2.10', {}, 'https://other.example.test', false],
    [null, {}, origin, false],
    ['192.0.2.10, 192.0.2.11', {}, origin, false],
    ['fe80::1%eth0', {}, origin, false],
    ['192.0.2.10:12345', {}, origin, false],
  ]) {
    const request = new Request(host + '/api/status', { headers: {
      'X-Forwarded-For': '203.0.113.99', 'X-Real-IP': '203.0.113.99', [edgeAddressHeader]: 'unverified',
      ...(ip === null ? {} : { 'CF-Connecting-IP': ip }),
    } })
    Object.defineProperty(request, 'cf', { value: cf })
    const headers = new Headers(request.headers)
    await setEdgeAddressProof(request, headers, origin, key)
    if (accepted) assert.equal(headers.get(edgeAddressHeader).split(' ')[1], ip)
    else assert.equal(headers.get(edgeAddressHeader), null)
  }
})
