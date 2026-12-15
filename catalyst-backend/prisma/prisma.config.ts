import path from 'path';
import { defineConfig } from 'prisma/config';
import dotenv from 'dotenv';

dotenv.config({ path: path.join(__dirname, '..', '.env') });

export default defineConfig({
  schema: path.join(__dirname, 'schema.prisma'),
  datasource: {
    url: process.env.DATABASE_URL!,
    // `prisma migrate diff --from-migrations` needs an empty shadow database.
    // Derive a sibling database name so a fresh cluster only has to create it.
    // Image builds run `prisma generate` without DATABASE_URL; skip then.
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL ?? (() => {
      if (!process.env.DATABASE_URL) return undefined;
      const url = new URL(process.env.DATABASE_URL);
      const db = url.pathname.replace(/^\//, '');
      url.pathname = `/${db}_shadow`;
      return url.toString();
    })(),
  },
  migrations: {
    seed: 'tsx prisma/seed.ts',
  },
});
