// Reviewed installer for the Minecraft template created by the development
// seed (prisma/seed.ts). mcjars.app is a third-party service that supplies the
// build's *installation plan* (which jar or zip to fetch, what to unpack and
// remove). Only that data is consumed: the plan is applied by the interpreter
// below, which ships with the template. The generated bash script mcjars.app
// offers for a build used to be downloaded and executed sight unseen, which
// left an operator no way to verify what an installation would run (#432).
//
// The plan shape is `installation: [[{type, ...}], ...]` — stages of steps run
// in order, each step one of:
//   download: { url, file, size }  fetch `url` into `file`, check the size
//   unzip:    { file, location }   unpack `file` into `location`
//   remove:   { location }         delete `location`
// Anything else stops the installation.

/**
 * The plan interpreter, run as `python3 -c '<this>'` with the build record on
 * stdin. Keep it free of single quotes and backslashes: it is embedded in a
 * single-quoted bash argument and in a JS template literal.
 */
export const MCJARS_PLAN_INTERPRETER = String.raw`import json, shutil, subprocess, sys, zipfile
from pathlib import Path

def fail(msg):
    print(f"[mcjars] ERROR: {msg}", file=sys.stderr)
    sys.exit(1)

root = Path.cwd().resolve()

def target(rel):
    """Resolve a plan path inside the working directory only."""
    if not isinstance(rel, str) or not rel or rel.startswith(("/", "~")):
        fail(f"unsafe path in plan: {rel!r}")
    try:
        p = (root / rel).resolve()
    except (OSError, ValueError):
        fail(f"unsafe path in plan: {rel!r}")
    if p == root or root not in p.parents:
        fail(f"unsafe path in plan: {rel!r}")
    return p

try:
    plan = json.load(sys.stdin)["installation"]
    if not isinstance(plan, list) or not plan:
        raise ValueError("empty installation plan")
except Exception as e:
    fail(f"could not read the installation plan: {e}")

for stage in plan:
    if not isinstance(stage, list):
        stage = [stage]
    for step in stage:
        kind = step.get("type") if isinstance(step, dict) else None
        if kind == "download":
            url = step.get("url", "")
            if not isinstance(url, str) or not url.startswith("https://"):
                fail(f"refusing a non-https download: {url!r}")
            dest = target(step.get("file"))
            dest.parent.mkdir(parents=True, exist_ok=True)
            if dest.is_dir() and not dest.is_symlink():
                shutil.rmtree(dest)
            dest.unlink(missing_ok=True)
            result = subprocess.run(["curl", "-fsSL", "--retry", "3", "-o", str(dest), url])
            if result.returncode != 0 or not dest.is_file():
                dest.unlink(missing_ok=True)
                fail(f"download failed for {dest.name} (curl exit {result.returncode})")
            actual = dest.stat().st_size
            expected = step.get("size")
            if expected and actual != int(expected):
                dest.unlink()
                fail(f"{dest.name} is {actual} bytes, the plan says {expected}")
            print(f"[mcjars] Downloaded {dest.name} ({actual} bytes)")
        elif kind == "unzip":
            archive = target(step.get("file"))
            location = step.get("location", ".")
            out = root if location in (".", "./") else target(location)
            out.mkdir(parents=True, exist_ok=True)
            with zipfile.ZipFile(archive) as zf:
                for member in zf.infolist():
                    resolved = (out / member.filename).resolve()
                    if resolved != out and out not in resolved.parents:
                        fail(f"zip entry escapes {location}: {member.filename}")
                    zf.extract(member, out)
                    mode = member.external_attr >> 16
                    if mode:
                        resolved.chmod(mode & 0o777)
            print(f"[mcjars] Extracted {archive.name} into {location}")
        elif kind == "remove":
            loc = target(step.get("location"))
            if loc.is_symlink() or not loc.is_dir():
                loc.unlink(missing_ok=True)
            else:
                shutil.rmtree(loc)
            print(f"[mcjars] Removed {loc.name}")
        else:
            fail(f"unsupported installation step: {kind!r}")`;

/**
 * The seed template's install script. It resolves the build record through the
 * mcjars.app API and hands that record's installation plan to the interpreter
 * above; nothing fetched from mcjars.app is ever executed.
 */
export const MINECRAFT_INSTALL_SCRIPT = `#!/bin/bash
# Catalyst Minecraft Server installer
# Supports: Vanilla, Paper, Fabric, Forge, NeoForge, Quilt, Spigot, Purpur,
# Folia, Pufferfish, Mohist, Arclight, Sponge, Leaves, Canvas, Velocity, BungeeCord
#
# mcjars.app is a third-party service (not affiliated with Catalyst or Mojang)
# that supplies the *data* installed here: the build's installation plan, the
# server jar, or a zip holding the jar and its libraries. This script is the
# only code that runs: the plan is read and only its download, unzip and remove
# steps are carried out, each checked before it runs. No script generated by
# mcjars.app is downloaded or executed (#432).

MCJARS_API="https://mcjars.app"
TYPE="\${SERVER_TYPE}"
VERSION="\${MINECRAFT_VERSION}"
BUILD_NUM="\${BUILD_NUMBER}"

echo "[mcjars] Starting installation for type=\${TYPE} version=\${VERSION} build=\${BUILD_NUM}"

# Resolve 'latest' version to an actual version string
if [ "\${VERSION}" = "latest" ] || [ -z "\${VERSION}" ]; then
  echo "[mcjars] Resolving latest supported release for \${TYPE}..."
  VERSION=$(curl -s "\${MCJARS_API}/api/v3/builds/types/\${TYPE}/versions" | python3 -c "
import json, sys
try:
    data = json.load(sys.stdin)
    for v in data['versions']['data']:
        if v.get('supported') and v.get('type') == 'RELEASE':
            print(v['id'])
            sys.exit(0)
    for v in data['versions']['data']:
        if v.get('supported'):
            print(v['id'])
            sys.exit(0)
    print('ERROR: No supported versions found', file=sys.stderr)
    sys.exit(1)
except Exception as e:
    print(f'ERROR: {e}', file=sys.stderr)
    sys.exit(1)
" 2>&1)
  if echo "\${VERSION}" | grep -q '^ERROR'; then
    echo "[mcjars] Failed to resolve version: \${VERSION}"
    exit 1
  fi
  echo "[mcjars] Resolved latest version: \${VERSION}"
fi

# Get the required Java version from the mcjars API
JAVA_VER=$(curl -s "\${MCJARS_API}/api/v1/version/\${VERSION}" | python3 -c "
import json, sys
try:
    data = json.load(sys.stdin)
    print(data.get('version', {}).get('java', 21))
except Exception:
    print(21)
" 2>/dev/null || echo 21)
echo "[mcjars] Minecraft \${VERSION} requires Java \${JAVA_VER}"
echo "[mcjars] Ensure you selected the correct Java image variant"

# Resolve the build record - latest or specific build number. The record
# carries the installation plan applied below.
if [ "\${BUILD_NUM}" = "latest" ] || [ -z "\${BUILD_NUM}" ]; then
  echo "[mcjars] Fetching latest build for \${TYPE} \${VERSION}..."
  BUILD_JSON=$(curl -s "\${MCJARS_API}/api/v3/builds/types/\${TYPE}/versions/\${VERSION}/latest" | python3 -c "
import json, sys
try:
    print(json.dumps(json.load(sys.stdin)['build']))
except Exception as e:
    print(f'ERROR: {e}', file=sys.stderr)
    sys.exit(1)
" 2>&1)
else
  echo "[mcjars] Fetching build \${BUILD_NUM} for \${TYPE} \${VERSION}..."
  BUILD_JSON=$(curl -s "\${MCJARS_API}/api/v1/builds/\${TYPE}/\${VERSION}" | python3 -c "
import json, sys
try:
    data = json.load(sys.stdin)
    target = '\${BUILD_NUM}'
    for b in data['builds']:
        if str(b.get('buildNumber', '')) == target or b.get('name', '').lstrip('#') == target:
            print(json.dumps(b))
            sys.exit(0)
    if data['builds']:
        print(json.dumps(data['builds'][0]))
    else:
        print('ERROR: No builds found', file=sys.stderr)
        sys.exit(1)
except Exception as e:
    print(f'ERROR: {e}', file=sys.stderr)
    sys.exit(1)
" 2>&1)
fi

if echo "\${BUILD_JSON}" | grep -q '^ERROR'; then
  echo "[mcjars] Failed to resolve build: \${BUILD_JSON}"
  exit 1
fi
echo "\${BUILD_JSON}" | python3 -c "
import json, sys
b = json.load(sys.stdin)
print('[mcjars] Build', b.get('name', '?'), 'uuid', b.get('uuid'))
"

# Apply the installation plan with this reviewed installer
echo "[mcjars] Applying the mcjars.app installation plan with Catalyst's bundled installer..."
echo "\${BUILD_JSON}" | python3 -c '${MCJARS_PLAN_INTERPRETER}' || exit 1

# Accept EULA if set
if [ "\${EULA}" = "true" ]; then
  echo "[mcjars] Accepting Minecraft EULA"
  echo "eula=true" > eula.txt
fi

# Verify installation
if [ -f server.jar ]; then
  SIZE=$(stat -c%s server.jar 2>/dev/null || stat -f%z server.jar 2>/dev/null || echo '?')
  echo "[mcjars] server.jar installed (\${SIZE} bytes)"
elif [ -f unix_args.txt ]; then
  echo "[mcjars] Forge/NeoForge installation detected (unix_args.txt present)"
else
  echo "[mcjars] WARNING: No server.jar or unix_args.txt found after installation"
fi

echo "[mcjars] Installation complete"`.trim();
