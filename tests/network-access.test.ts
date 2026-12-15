import assert from 'node:assert/strict'
import test from 'node:test'

import { isLocalOrLanHostname, isLocalOrLanOrigin } from '../src/lib/network-access.ts'

test('isLocalOrLanHostname recognizes loopback and LAN hostnames', () => {
  const hosts = [
    'localhost', '  Studio.LocalHost.  ', 'gallery.studio.localhost', '  Studio.Local.  ',
    '127.0.0.0', '127.0.0.1', '127.255.255.255',
    '10.0.0.0', '10.255.255.255', '172.16.0.0', '172.31.255.255',
    '192.168.0.0', '192.168.255.255', '169.254.0.0', '169.254.255.255', ' 192.168.1.10. ',
    '::1', ' [0:0:0:0:0:0:0:1]. ',
    '[fc00::]', '  [FDFF:FFFF::1]  ', 'fe80::1', 'febf:ffff::1',
    '::ffff:127.0.0.1', '::ffff:192.168.1.10', '[::ffff:c0a8:10a]', '0:0:0:0:0:ffff:0a00:1',
  ]

  for (const host of hosts) assert.equal(isLocalOrLanHostname(host), true, host)
})

test('isLocalOrLanHostname rejects remote, shared, and invalid hostnames', () => {
  const hosts = [
    'gallery.example.com', 'bananahub.gallery', 'localhost.example.com', 'studio.local.example.com',
    'local', 'notlocalhost', '.local',
    '8.8.8.8', '126.255.255.255', '128.0.0.0', '9.255.255.255', '11.0.0.0',
    '172.15.0.1', '172.32.0.1', '192.167.1.1', '192.169.0.0', '169.253.255.255', '169.255.0.0',
    '100.64.0.0', '100.100.100.100', '100.127.255.255',
    '::', '2001:4860:4860::8888', 'fbff::1', 'fe00::1', 'fe7f:ffff::1', 'fec0::1',
    '::ffff:8.8.8.8', '[::ffff:6440:1]', '::192.168.1.10',
    '', '   ', '127.0.0.256', '10.0.-1.1', '192.168.0', '127.1', '0177.0.0.1',
    '192.168.1.1:4173', '[127.0.0.1]', '[::1]:4173', 'fc00:::1', 'fe80::garbage', '::ffff:192.168.1.256',
  ]

  for (const host of hosts) assert.equal(isLocalOrLanHostname(host), false, host)
})

test('isLocalOrLanOrigin uses hostname and falls back to remote when unavailable', () => {
  assert.equal(isLocalOrLanOrigin({ hostname: 'studio.local' }), true)
  assert.equal(isLocalOrLanOrigin({ hostname: 'gallery.example.com' }), false)
  assert.equal(isLocalOrLanOrigin({ hostname: '' }), false)
  assert.equal(isLocalOrLanOrigin(), false)
  assert.equal(isLocalOrLanOrigin({ get hostname(): string { throw new Error('unavailable') } }), false)
})
