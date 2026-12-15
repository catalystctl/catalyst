import type { MigrationPhase } from './types.js';
export interface MigrationEvents {
  progress: [data: {
    jobId: string;
    phase: MigrationPhase;
    current: number;
    total: number;
    message: string;
  }];
  phaseStart: [data: { jobId: string; phase: MigrationPhase }];
  phaseComplete: [data: { jobId: string; phase: MigrationPhase }];
  error: [data: { jobId: string; phase: MigrationPhase; error: string }];
  complete: [data: { jobId: string }];
  log: [data: { jobId: string; level: string; message: string; phase?: string }];
}
