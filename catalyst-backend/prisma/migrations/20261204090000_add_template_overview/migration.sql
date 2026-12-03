-- A template can carry an operator guide (Markdown) that the server overview
-- shows as an Overview tab (issue #450). Null means "no guide": the tab is
-- hidden rather than shown empty.
ALTER TABLE "ServerTemplate" ADD COLUMN "overview" TEXT;
