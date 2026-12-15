import path from 'path';
import { defineConfig } from 'prisma/config';
import dotenv from 'dotenv';

dotenv.config({ path: path.join(__dirname, '..', '.env') });

export default defineConfig({
  schema: path.join(__dirname, 'schema.prisma'),
  datasource: {
    url: process.env.DATABASE_URL!,
    // `prisma migrate diff --from-migrations` needs a scratch database to
    // replay the committed migrations into. Prefer an explicit
    // SHADOW_DATABASE_URL; otherwise reuse the test database with a `_shadow`
    // suffix so local runs work without extra setup.
    shadowDatabaseUrl:
      process.env.SHADOW_DATABASE_URL ||
      (process.env.DATABASE_URL
        ? process.env.DATABASE_URL.replace(
            /\/([^/?]+)(\?|$)/,
            (_m, name: string, tail: string) => `/${name}_shadow${tail}`,
          )
        : undefined),
  },
  migrations: {
    seed: 'tsx prisma/seed.ts',
  },
});
