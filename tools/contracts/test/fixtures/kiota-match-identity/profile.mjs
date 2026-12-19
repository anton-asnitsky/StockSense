// Minimal identity projection of the 17 dpkg matches from run 50273655455.
const version = '14.2.0-4ubuntu2~24.04.2';
const purl = 'pkg:deb/ubuntu/gcc-14@14.2.0-4ubuntu2~24.04.2?distro=ubuntu';
export const component = { name: 'gcc-14', version, purl,
  'bom-ref': purl + '&package-id=98b235bf49a4d25e' };

export function rawProfile() {
  const matches = [];
  for (const number of [114691, 115456, 115455, 102010, 125709, 114690]) {
    const id = 'CVE-2026-' + number;
    const releases = number === 102010 ? ['26.04', '26.10'] : ['26.04', '24.04', '26.10'];
    for (const release of releases) {
      const fixed = number === 102010 && release === '26.04';
      const update = '14.3.0-14ubuntu1.1';
      matches.push({
        artifact: { id: component['bom-ref'], name: 'gcc-14', version, purl, type: 'deb' },
        vulnerability: { id, namespace: 'ubuntu:distro:ubuntu:24.04', severity: 'Medium',
          fix: fixed ? { state: 'fixed', versions: [update],
            available: [{ version: update, date: '2026-12-11', kind: 'advisory' }] }
            : { state: 'not-fixed', versions: [] } },
        matchDetails: [{ type: 'exact-direct-match', matcher: 'dpkg-matcher',
          searchedBy: { distro: { type: 'ubuntu', version: '' },
            package: { name: 'gcc-14', version }, namespace: 'ubuntu:distro:ubuntu:' + release },
          found: { vulnerabilityID: id,
            versionConstraint: fixed ? '< 14.3.0-14ubuntu1.1 (deb)' : 'none (unknown)' },
          ...(fixed ? { fix: { suggestedVersion: update } } : {}) }]
      });
    }
  }
  return { matches };
}
