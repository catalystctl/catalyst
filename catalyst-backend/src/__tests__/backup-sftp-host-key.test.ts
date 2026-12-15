import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "crypto";
import type { AddressInfo } from "net";
import { Server as SshServer, utils as sshUtils } from "ssh2";
import {
  createSftpHostVerifier,
  fingerprintSshHostKey,
  formatSshHostKeyFingerprint,
  parseSshHostKeyFingerprint,
} from "../lib/ssh-host-key.js";
import {
  buildBackupPaths,
  connectSftp,
} from "../services/backup-storage.js";

const hostKeyPair = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
const parsedHostKey = sshUtils.parseKey(hostKeyPair.privateKey);
if (Array.isArray(parsedHostKey) || parsedHostKey instanceof Error) {
  throw new Error("Failed to parse generated SSH host key");
}
const hostKeyBlob: Buffer = parsedHostKey.getPublicSSH();
const hostFingerprint = fingerprintSshHostKey(hostKeyBlob);

const otherKeyBlob = Buffer.from("a different SSH host key");
const otherFingerprint = fingerprintSshHostKey(otherKeyBlob);

const baseConfig = {
  host: "127.0.0.1",
  port: 0,
  username: "backup",
  password: "secret",
  privateKey: undefined,
  privateKeyPassphrase: undefined,
  basePath: "/",
  hostKeyFingerprint: hostFingerprint,
};

describe("SSH host-key fingerprint parsing", () => {
  it("accepts the OpenSSH SHA256:<base64> form with or without padding", () => {
    const digest = crypto.createHash("sha256").update(hostKeyBlob).digest();
    const padded = `SHA256:${digest.toString("base64")}`;
    const unpadded = `SHA256:${digest.toString("base64").replace(/=+$/, "")}`;

    expect(parseSshHostKeyFingerprint(padded)).toEqual(digest);
    expect(parseSshHostKeyFingerprint(unpadded)).toEqual(digest);
    expect(parseSshHostKeyFingerprint(`  ${unpadded}\n`)).toEqual(digest);
    expect(formatSshHostKeyFingerprint(digest)).toBe(unpadded);
    expect(fingerprintSshHostKey(hostKeyBlob)).toBe(unpadded);
  });

  it("rejects missing, non-SHA256, malformed, and wrong-length values", () => {
    expect(parseSshHostKeyFingerprint(undefined)).toBeNull();
    expect(parseSshHostKeyFingerprint(null)).toBeNull();
    expect(parseSshHostKeyFingerprint("")).toBeNull();
    expect(parseSshHostKeyFingerprint("MD5:aa:bb")).toBeNull();
    expect(parseSshHostKeyFingerprint("SHA256:")).toBeNull();
    expect(parseSshHostKeyFingerprint("SHA256:not base64!")).toBeNull();
    expect(parseSshHostKeyFingerprint("SHA256:AAAA")).toBeNull();
    // 32 bytes with non-canonical trailing padding bits.
    expect(parseSshHostKeyFingerprint("SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==")).toBeNull();
  });
});

describe("SFTP host verifier", () => {
  it("accepts the pinned host key", () => {
    const verify = createSftpHostVerifier(hostFingerprint);
    expect(verify(hostKeyBlob)).toBe(true);
  });

  it("rejects a different host key", () => {
    const verify = createSftpHostVerifier(hostFingerprint);
    expect(verify(otherKeyBlob)).toBe(false);
  });

  it("fails closed when the pin is missing or malformed", () => {
    expect(createSftpHostVerifier(undefined)(hostKeyBlob)).toBe(false);
    expect(createSftpHostVerifier(null)(hostKeyBlob)).toBe(false);
    expect(createSftpHostVerifier("")(hostKeyBlob)).toBe(false);
    expect(createSftpHostVerifier("SHA256:AAAA")(hostKeyBlob)).toBe(false);
    expect(createSftpHostVerifier("MD5:whatever")(hostKeyBlob)).toBe(false);
  });

  it("fails closed when the presented key is not a Buffer", () => {
    const verify = createSftpHostVerifier(hostFingerprint);
    expect(verify("not-a-key" as unknown as Buffer)).toBe(false);
  });
});

describe("SFTP backup config host-key pin", () => {
  it("refuses to resolve an SFTP backup path without a pin", () => {
    const server = {
      backupSftpConfig: {
        host: "127.0.0.1",
        port: 22,
        username: "backup",
        password: "secret",
        basePath: "/backups",
      },
    };
    expect(() => buildBackupPaths("uuid-1", "nightly", "sftp", server)).toThrow(
      /fingerprint/i,
    );
  });
});

describe("connectSftp host key verification (local ssh2 server)", () => {
  let server: SshServer;
  let port: number;

  beforeAll(async () => {
    server = new SshServer({ hostKeys: [hostKeyPair.privateKey] }, (client: any) => {
      // A rejected host key aborts the handshake; ssh2 surfaces that on the
      // server-side connection. Without a listener Node treats it as an
      // uncaught exception and fails the whole suite.
      client.on("error", () => {});
      client.on("authentication", (ctx: any) => ctx.accept());
      client.on("ready", () => {
        client.on("session", (acceptSession: any) => {
          const session = acceptSession();
          session.on("sftp", (acceptSftp: any) => {
            acceptSftp();
          });
        });
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("connects when the server host key matches the pin", async () => {
    const connection = await connectSftp({ ...baseConfig, port });
    expect(connection.sftp).toBeTruthy();
    connection.client.end();
  });

  it("rejects the connection when the server host key does not match", async () => {
    await expect(
      connectSftp({ ...baseConfig, port, hostKeyFingerprint: otherFingerprint }),
    ).rejects.toThrow();
  });

  it("rejects the connection when the pin is missing", async () => {
    await expect(
      connectSftp({ ...baseConfig, port, hostKeyFingerprint: undefined } as any),
    ).rejects.toThrow();
  });
});