/**
 * Base32 Geohash encoder and proximity prefix utilities
 * for location-based Firestore queries and nearby responder discovery.
 */

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

const NEIGHBOR_BORDERS: Record<'north' | 'south' | 'east' | 'west', Record<'even' | 'odd', string>> = {
  north: { even: 'prxz', odd: 'bcfguvyz' },
  south: { even: '028b', odd: '0145hjnp' },
  east: { even: 'bcfguvyz', odd: 'prxz' },
  west: { even: '0145hjnp', odd: '028b' },
};

const NEIGHBOR_LOOKUP: Record<'north' | 'south' | 'east' | 'west', Record<'even' | 'odd', string>> = {
  north: {
    even: 'p0r21436x8zb9dcf5h7kjnmqesgutwvy',
    odd: 'bc01fg45238967deuvhjyznpkmstqrwx',
  },
  south: {
    even: '14365h7k9dcfesgujnmqp0r2twvyx8zb',
    odd: '238967debc01fg45kmstqrwxuvhjyznp',
  },
  east: {
    even: 'bc01fg45238967deuvhjyznpkmstqrwx',
    odd: 'p0r21436x8zb9dcf5h7kjnmqesgutwvy',
  },
  west: {
    even: '238967debc01fg45kmstqrwxuvhjyznp',
    odd: '14365h7k9dcfesgujnmqp0r2twvyx8zb',
  },
};

export function encodeGeohash(latitude: number, longitude: number, precision = 7): string {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return '';
  }
  const lat = Math.max(-90, Math.min(90, latitude));
  const lng = Math.max(-180, Math.min(180, longitude));
  const targetLen = Math.max(1, Math.min(12, Math.trunc(precision)));

  let latMin = -90.0;
  let latMax = 90.0;
  let lngMin = -180.0;
  let lngMax = 180.0;

  let isEvenBit = true;
  let bit = 0;
  let ch = 0;
  let hash = '';

  while (hash.length < targetLen) {
    if (isEvenBit) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch |= 1 << (4 - bit);
        lngMin = mid;
      } else {
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch |= 1 << (4 - bit);
        latMin = mid;
      } else {
        latMax = mid;
      }
    }

    isEvenBit = !isEvenBit;
    if (bit < 4) {
      bit++;
    } else {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }

  return hash;
}

export function getAdjacentGeohash(
  geohash: string,
  direction: 'north' | 'south' | 'east' | 'west'
): string {
  if (!geohash || geohash.length === 0) return '';
  const lower = geohash.toLowerCase();
  const lastChar = lower.slice(-1);
  const parity: 'even' | 'odd' = lower.length % 2 === 0 ? 'even' : 'odd';
  let parent = lower.slice(0, -1);

  if (NEIGHBOR_BORDERS[direction][parity].includes(lastChar) && parent.length > 0) {
    parent = getAdjacentGeohash(parent, direction);
  }

  const lookupIndex = NEIGHBOR_LOOKUP[direction][parity].indexOf(lastChar);
  if (lookupIndex < 0) return lower;
  return `${parent}${BASE32[lookupIndex]}`;
}

export function geohashPrecisionForRadiusKm(radiusKm: number): number {
  if (radiusKm <= 0.6) return 6; // ~1.2 x 0.6 km cells
  if (radiusKm <= 6) return 5;   // ~4.9 x 4.9 km cells
  if (radiusKm <= 25) return 4;  // ~39 x 19.5 km cells
  if (radiusKm <= 100) return 3; // ~156 x 156 km cells
  return 2;
}

/**
 * Returns the 9 geohash prefix cells (center + 8 surrounding neighbors) covering
 * the requested radius around (latitude, longitude) for Firestore prefix range queries.
 */
export function getGeohashPrefixesForRadiusKm(
  latitude: number,
  longitude: number,
  radiusKm = 5
): string[] {
  const precision = geohashPrecisionForRadiusKm(radiusKm);
  const center = encodeGeohash(latitude, longitude, precision);
  if (!center) return [];

  const n = getAdjacentGeohash(center, 'north');
  const s = getAdjacentGeohash(center, 'south');
  const e = getAdjacentGeohash(center, 'east');
  const w = getAdjacentGeohash(center, 'west');
  const ne = getAdjacentGeohash(n, 'east');
  const nw = getAdjacentGeohash(n, 'west');
  const se = getAdjacentGeohash(s, 'east');
  const sw = getAdjacentGeohash(s, 'west');

  return Array.from(new Set([center, n, s, e, w, ne, nw, se, sw].filter(Boolean)));
}
