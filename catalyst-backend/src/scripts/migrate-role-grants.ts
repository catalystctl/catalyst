import 'dotenv/config';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pool, prisma } from '../db.js';
import { syncAllUserAdminRoleColumns } from '../auth.js';
import {
  applyRbacMigration,
  getRbacMigrationStatus,
  planRbacMigration,
  rollbackRbacMigration,
} from '../services/rbac-migration.js';

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function emit(value: unknown, args: readonly string[]): Promise<void> {
  const output = JSON.stringify(value, null, 2);
  const out = option(args, '--out');
  if (out) await writeFile(resolve(out), `${output}\n`, 'utf8');
  process.stdout.write(`${output}\n`);
}

function usage(): void {
  process.stdout.write(`Usage:
  pnpm rbac:status
  pnpm rbac:dry-run [-- --out rbac-migration-report.json]
  pnpm rbac:apply -- --checksum <plan-checksum> --yes
  pnpm rbac:rollback -- --checksum <baseline-checksum> --yes

Entrypoint mode applies only a plan with no unexplained differences.\n`);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const args = [...argv];
  const entrypoint = args.includes('--entrypoint');
  const command = entrypoint ? 'entrypoint' : args.find((arg) => !arg.startsWith('--')) ?? 'plan';

  try {
    if (command === 'status') {
      await emit(await getRbacMigrationStatus(prisma), args);
      return 0;
    }

    if (command === 'plan' || command === 'entrypoint') {
      if (command === 'entrypoint') {
        const status = await getRbacMigrationStatus(prisma);
        if (status.active) {
          await emit({ message: 'RBAC grants migration is already active; no action taken.', status }, args);
          return 0;
        }
      }

      const plan = await planRbacMigration(prisma);
      if (command === 'plan') {
        await emit(plan, args);
        return plan.unexplainedDifferences.length === 0 ? 0 : 2;
      }

      if (plan.unexplainedDifferences.length > 0) {
        await emit({
          message: 'RBAC data migration deferred for manual review; legacy authorization remains active.',
          checksum: plan.checksum,
          unexplainedDifferences: plan.unexplainedDifferences,
          intentionalChanges: plan.intentionalChanges,
          issues: plan.issues,
        }, args);
        return 2;
      }

      const result = await applyRbacMigration(plan, { confirmedChecksum: plan.checksum });
      await syncAllUserAdminRoleColumns();
      await emit({ message: 'RBAC grants migration applied.', result }, args);
      return 0;
    }

    if (command === 'apply' || command === 'rollback') {
      const checksum = option(args, '--checksum');
      if (!checksum || !args.includes('--yes')) {
        usage();
        return 2;
      }

      if (command === 'apply') {
        const plan = await planRbacMigration(prisma);
        const result = await applyRbacMigration(plan, { confirmedChecksum: checksum });
        await syncAllUserAdminRoleColumns();
        await emit({ message: 'RBAC grants migration applied.', result }, args);
      } else {
        await rollbackRbacMigration({ expectedChecksum: checksum });
        await syncAllUserAdminRoleColumns();
        await emit({ message: 'RBAC grants migration rolled back.', status: await getRbacMigrationStatus(prisma) }, args);
      }
      return 0;
    }

    usage();
    return 2;
  } catch (error) {
    console.error(`RBAC migration ${command} failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

const invokedAsScript = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedAsScript) {
  process.exitCode = await main();
}
