-- A sample whose memory counter could not be read used to be stored as 0,
-- so the history graph showed a drop to zero long after readings resumed
-- (#443). NULL means "no reading": the graph leaves a gap and the other
-- metrics of the sample are kept. A measured 0 stays 0.
ALTER TABLE "ServerMetrics" ALTER COLUMN "memoryUsageMb" DROP NOT NULL;
ALTER TABLE "ServerStat" ALTER COLUMN "memoryUsed" DROP NOT NULL;
