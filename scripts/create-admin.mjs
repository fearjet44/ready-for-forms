// Create an initial user (admin by default) cleanly via CLI without starting the web server:
//   npm run create-admin -- --email admin@example.com --name "Chief Pilot" --password "long-passphrase" [--pin 1234] [--role admin]
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { createRepository } from '../src/storage/index.js';
import { createAuthService } from '../src/auth/service.js';

const { values: opts } = parseArgs({
  options: {
    email: { type: 'string' },
    name: { type: 'string' },
    password: { type: 'string' },
    pin: { type: 'string' },
    role: { type: 'string', default: 'admin' },
  },
});

let { email, name, password, pin, role } = opts;

if ((!email || !password) && stdin.isTTY) {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    if (!email) email = (await rl.question('Email: ')).trim();
    if (!name) name = (await rl.question('Display name [Admin]: ')).trim() || 'Admin';
    if (!password) password = await rl.question('Password (10+ characters): ');
    if (pin === undefined) {
      const entered = (await rl.question('Optional signing PIN (4-8 digits, blank to skip): ')).trim();
      if (entered) pin = entered;
    }
  } finally {
    rl.close();
  }
}

if (!email || !password) {
  console.error('usage: npm run create-admin -- --email <email> --password <10+ chars> [--name <name>] [--pin <4-8 digits>] [--role admin]');
  process.exit(2);
}

const config = loadConfig();
const repo = await createRepository(config.db);
try {
  await repo.migrate();
  const authService = createAuthService({ repo, config });
  const user = await authService.createUser({
    email,
    displayName: name || 'Admin',
    role,
    password,
    pin,
  });
  console.log(JSON.stringify({ id: user.id, email: user.email, displayName: user.displayName, role: user.role, hasPin: user.hasPin }, null, 2));
} finally {
  await repo.close();
}
