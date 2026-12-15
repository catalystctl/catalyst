-- Server.locationId is a denormalization of Node.locationId. Correct any
-- existing rows that drifted from their node's location.
UPDATE "Server" s
SET "locationId" = n."locationId"
FROM "Node" n
WHERE s."nodeId" = n."id"
  AND s."locationId" <> n."locationId";
