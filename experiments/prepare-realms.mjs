import { mkdir, readFile, writeFile } from 'node:fs/promises';

const template = JSON.parse(await readFile(new URL('../keycloak/requests-realm.json', import.meta.url), 'utf8'));
const out = new URL('./realms/', import.meta.url);
await mkdir(out, { recursive: true });

for (const [realm, policy] of [
  ['bench-argon2', 'hashAlgorithm(argon2) and hashIterations(5)'],
  ['bench-pbkdf2', 'hashAlgorithm(pbkdf2-sha512) and hashIterations(210000)'],
]) {
  const definition = structuredClone(template);
  definition.realm = realm;
  definition.passwordPolicy = policy;
  definition.users = Array.from({ length: 60 }, (_, i) => {
    const username = `bench-${String(i + 1).padStart(3, '0')}`;
    return {
      username, enabled: true, emailVerified: true,
      email: `${username}@example.test`, firstName: username, lastName: 'Benchmark',
      credentials: [{ type: 'password', value: 'benchmark-password', temporary: false }],
      clientRoles: { 'requests-bff': ['employee'] },
    };
  });
  await writeFile(new URL(`${realm}-realm.json`, out), JSON.stringify(definition, null, 2) + '\n');
}
