-- DropForeignKey
ALTER TABLE "Server" DROP CONSTRAINT "Server_nodeId_fkey";

-- AddForeignKey
ALTER TABLE "Server" ADD CONSTRAINT "Server_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "Node"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
