// ═════════════════════════════════════════════════════════════════════════════
//  DEVELOPMENT ONLY — DO NOT RUN IN PRODUCTION
//  Minimal seed that creates only the default admin user + role.
//  Fast. Use for e2e / screenshot tests. For production use the /setup route.
// ═════════════════════════════════════════════════════════════════════════════

import 'dotenv/config';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { auth, initAuth } from "../src/auth.js";
import { withRegistrationBypass } from '../src/lib/registration-gate.js';
import { seedAllowed } from '../src/lib/seed-guard.js';
initAuth();

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

async function main() {
  if (!seedAllowed()) {
    console.error('ERROR: Seed scripts must not be run in production.');
    console.error('For new production installs, open the /setup page in your browser.');
    console.error('If you really need to seed, set NODE_ENV=development or');
    console.error('SEED_ALLOW_DEFAULT_ADMIN=true to override this guard.');
    process.exit(1);
  }

  console.log('Seeding admin user + role...');

  let user: { id: string } | null = await prisma.user.findUnique({ where: { email: 'admin@example.com' } });

  if (!user) {
    const signUpResponse = await withRegistrationBypass(() => auth.api.signUpEmail({
      headers: new Headers({
        origin: process.env.FRONTEND_URL || 'http://localhost:5173',
      }),
      body: {
        email: 'admin@example.com',
        password: 'admin123',
        name: 'admin',
        username: 'admin',
      } as any,
      returnHeaders: true,
    }));

    const data = ((signUpResponse as { response?: { user?: { id: string } } }).response ??
      (signUpResponse as { user?: { id: string } }));
    user = data?.user ?? null;
  }

  if (!user) {
    throw new Error('Failed to create admin user via better-auth');
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { emailVerified: true },
  });

  const adminRole = await prisma.role.upsert({
    where: { name: 'Administrator' },
    update: { permissions: ['*'] },
    create: {
      name: 'Administrator',
      description: 'Full system access',
      permissions: ['*'],
    },
  });

  await prisma.user.update({
    where: { id: user.id },
    data: {
      role: 'administrator',
      roles: { connect: { id: adminRole.id } },
    },
  });

  console.log('✓ Admin user ready: admin@example.com / admin123');
}

main()
  .catch((err) => { console.error(err); process.exit(1); })
  .finally(async () => { await prisma.$disconnect(); });
