import { getCurrentVersion, normalizePanelVersion } from "./panel-version.js";

/**
 * Deployment script template previously embedded in server.ts.
 * Bootstraps a node: elevates to root, fetches deploy-agent.sh with the node's
 * API key passed via a 0600 file (never argv/URL), and runs it.
 */
export function generateDeploymentScript(
	backendUrl: string,
	nodeId: string,
	hostName: string,
	apiKey: string,
	node: any,
): string {
	const shellEscape = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;

	// Build env var exports for any custom agent paths the admin configured.
	// The deploy-agent.sh will pick these up and write them into config.toml.
	const pathEnvLines: string[] = [];
	if (node.serverDataDir) pathEnvLines.push(`export DATA_DIR=${shellEscape(node.serverDataDir)}`);
	if (node.consoleLogDir) pathEnvLines.push(`export CONSOLE_LOG_DIR=${shellEscape(node.consoleLogDir)}`);
	if (node.cniDir) pathEnvLines.push(`export CNI_DIR=${shellEscape(node.cniDir)}`);
	if (node.cniBinDir) pathEnvLines.push(`export CNI_BIN_DIR=${shellEscape(node.cniBinDir)}`);
	if (node.cniDataDir) pathEnvLines.push(`export CNI_DATA_DIR=${shellEscape(node.cniDataDir)}`);
	if (node.cniResultsDir) pathEnvLines.push(`export CNI_RESULTS_DIR=${shellEscape(node.cniResultsDir)}`);
	if (node.cniBridgeName) pathEnvLines.push(`export CNI_BRIDGE_NAME=${shellEscape(node.cniBridgeName)}`);
	if (node.cniBridgeSubnet) pathEnvLines.push(`export CNI_BRIDGE_SUBNET=${shellEscape(node.cniBridgeSubnet)}`);
	if (node.systemdOverrideDir) pathEnvLines.push(`export SYSTEMD_OVERRIDE_DIR=${shellEscape(node.systemdOverrideDir)}`);
	if (node.agentConfigPath) pathEnvLines.push(`export CATALYST_CONFIG_PATH=${shellEscape(node.agentConfigPath)}`);
	if (node.agentReleaseRepo) pathEnvLines.push(`export AGENT_RELEASE_REPO=${shellEscape(node.agentReleaseRepo)}`);
	const panelVersion = normalizePanelVersion(getCurrentVersion());
	if (panelVersion) pathEnvLines.push(`export AGENT_VERSION=${shellEscape(panelVersion)}`);
	if (node.sftpPort && node.sftpPort !== 2022) pathEnvLines.push(`export SFTP_PORT=${shellEscape(String(node.sftpPort))}`);
	const pathExports = pathEnvLines.length > 0
		? `\n# --- Custom agent paths (from node configuration) ---\n${pathEnvLines.join("\n")}\n`
		: "";

	return `#!/usr/bin/env bash
set -euo pipefail

# --- Auto-elevate to root if needed -----------------------------------------------
if [ "\$EUID" -ne 0 ]; then
    if command -v sudo >/dev/null 2>&1; then
        echo "Not running as root — re-executing with sudo ..."
        exec sudo -- "\$(command -v bash || command -v sh)" "\$0" "\$@"
    else
        echo "ERROR: This script must be run as root and sudo is not available." >&2
        exit 1
    fi
fi
# ---------------------------------------------------------------------------

BACKEND_HTTP_URL=${shellEscape(backendUrl)}
case "$BACKEND_HTTP_URL" in
  ws://*) BACKEND_HTTP_URL="http://\${BACKEND_HTTP_URL#ws://}" ;;
  wss://*) BACKEND_HTTP_URL="https://\${BACKEND_HTTP_URL#wss://}" ;;
esac
BACKEND_HTTP_URL="\${BACKEND_HTTP_URL%/}"
BACKEND_HTTP_URL="\${BACKEND_HTTP_URL%/ws}"
BACKEND_HTTP_URL="\${BACKEND_HTTP_URL%/}"

NODE_ID=${shellEscape(nodeId)}
NODE_HOSTNAME=${shellEscape(hostName)}
${pathExports}
DEPLOY_SCRIPT_URL="\${BACKEND_HTTP_URL}/api/agent/deploy-script"
TMP_SCRIPT="$(mktemp /tmp/catalyst-deploy-agent.XXXXXX.sh)"
# Agent API key: kept out of argv and URLs — the bootstrap writes it to a 0600
# file and the deploy script reads it from CATALYST_API_KEY_FILE.
KEY_FILE="$(mktemp /tmp/catalyst-agent-key.XXXXXX)"
chmod 600 "$KEY_FILE"
# shellEscape already returns a single-quoted word — do NOT wrap it in double
# quotes. Doing so makes the single quotes literal, so the key file would
# contain 'catalyst_...' and config.toml would end up with api_key = "'...'".
printf '%s' ${shellEscape(apiKey)} > "$KEY_FILE"

cleanup() {
  rm -f "$TMP_SCRIPT" "$KEY_FILE"
}
trap cleanup EXIT

echo "Fetching deploy script from \${DEPLOY_SCRIPT_URL}"
curl -fsSL "\${DEPLOY_SCRIPT_URL}" -o "$TMP_SCRIPT"
chmod +x "$TMP_SCRIPT"

echo "Running deploy script..."
CATALYST_API_KEY_FILE="$KEY_FILE" "$TMP_SCRIPT" "$BACKEND_HTTP_URL" "$NODE_ID" "$NODE_HOSTNAME"
`;
}

