function isLocalOrLanIpv4(first: number, second: number): boolean {
  return first === 127 || first === 10
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 169 && second === 254)
}

export function isLocalOrLanHostname(hostname: string): boolean {
  let host = hostname.trim().toLowerCase().replace(/\.$/, '')
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
    if (!host.includes(':')) return false
  }

  if (host === 'localhost' || /^(?:[a-z0-9_-]+\.)+(?:local|localhost)$/.test(host)) return true

  if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(host)) {
    const octets = host.split('.').map(Number)
    return octets.every((octet) => octet <= 255) && isLocalOrLanIpv4(octets[0], octets[1])
  }

  if (!host.includes(':') || !/^[0-9a-f:.]+$/.test(host)) return false

  // Let the browser validate IPv6 syntax and normalize compressed and mapped addresses.
  let ipv6: string
  try {
    ipv6 = new URL(`http://[${host}]/`).hostname.slice(1, -1)
  } catch {
    return false
  }

  if (ipv6 === '::1') return true
  if (ipv6.startsWith('::ffff:')) {
    const highWord = Number.parseInt(ipv6.slice('::ffff:'.length), 16)
    return isLocalOrLanIpv4(highWord >> 8, highWord & 0xff)
  }

  const firstWord = Number.parseInt(ipv6, 16)
  return (firstWord >= 0xfc00 && firstWord <= 0xfdff)
    || (firstWord >= 0xfe80 && firstWord <= 0xfebf)
}

export function isLocalOrLanOrigin(loc?: Pick<Location, 'hostname'>): boolean {
  try {
    const hostname = (loc ?? (typeof window === 'undefined' ? undefined : window.location))?.hostname
    return hostname ? isLocalOrLanHostname(hostname) : false
  } catch {
    return false
  }
}
