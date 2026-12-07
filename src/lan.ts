/** True for loopback and private-network addresses, including host:port forms. */
export function isPrivateAddress(value: string): boolean {
  let host = value.trim().toLowerCase();
  if (!host) return false;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end === -1 ? host.slice(1) : host.slice(1, end);
  } else {
    const v4Port = host.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/);
    if (v4Port) host = v4Port[1];
    else if (/^[a-z0-9.-]+:\d+$/.test(host) && host.indexOf(":") === host.lastIndexOf(":")) {
      host = host.slice(0, host.lastIndexOf(":"));
    }
  }
  if (host.startsWith("::ffff:")) host = host.slice("::ffff:".length);
  if (host === "localhost" || host === "::1") return true;

  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if ([a, b, Number(v4[3]), Number(v4[4])].some((n) => n > 255)) return false;
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }

  if (host.includes(":")) {
    const first = Number.parseInt(host.split(":")[0] || "0", 16);
    if (Number.isNaN(first)) return false;
    if ((first & 0xfe00) === 0xfc00) return true;
    if ((first & 0xffc0) === 0xfe80) return true;
  }
  return false;
}

/**
 * Password login is the fallback when Google cannot be used.
 * A configured Google client on a public host stays mandatory.
 * Client-supplied errors do not count as Google being unavailable.
 */
export function passwordLoginPermitted(options: {
  passwordSet: boolean;
  googleConfigured: boolean;
  localNetwork: boolean;
}): boolean {
  if (!options.passwordSet) return false;
  if (!options.googleConfigured) return true;
  return options.localNetwork;
}

/** Password login is only for a private Host reached from a private peer. */
export function lanRequestAllowed(host: string, peer: string, forwarded: string[]): boolean {
  if (!isPrivateAddress(host)) return false;
  const addresses = [peer, ...forwarded.map((hop) => hop.trim()).filter(Boolean)];
  if (!addresses[0]) return false;
  return addresses.every((address) => isPrivateAddress(address));
}
