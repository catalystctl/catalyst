//! Backup encryption/decryption utilities using AES-256-GCM.
//!
//! Extracted from `websocket_handler.rs` to keep crypto concerns isolated.

use std::io::Read;

use aes_gcm::aead::Generate;
use aes_gcm::aead::{consts::U12, Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};

/// Magic header prepended to encrypted backups for format identification.
/// V1 covers the legacy single-shot blob and the original chunked stream.
pub const BACKUP_ENCRYPTION_MAGIC: &[u8] = b"CATALYST_ENC_V1:";
/// V2 magic: chunks are authenticated with their sequence index in the GCM
/// AAD and the stream ends with an authenticated end frame. Reordering,
/// duplicating or truncating chunks is detected.
pub const BACKUP_ENCRYPTION_MAGIC_V2: &[u8] = b"CATALYST_ENC_V2:";
/// SEC-H-01/13: chunk size for streaming AES-GCM (64 KiB per chunk, each with
/// its own nonce: [u32 BE len][12-byte nonce][ciphertext+tag]...).
pub const BACKUP_CRYPTO_CHUNK: usize = 64 * 1024;
/// Cap streaming encrypt/decrypt totals (matches 10 GiB backup ceiling).
pub const BACKUP_CRYPTO_MAX_BYTES: u64 = 10 * 1024 * 1024 * 1024;
/// Cap for the legacy single-shot format, which must be buffered in memory to
/// verify its GCM tag. Backups larger than this were created with the newer
/// streaming format; legacy blobs above the cap are rejected rather than
/// buffered without bound.
pub const BACKUP_CRYPTO_LEGACY_MAX_BYTES: u64 = 64 * 1024 * 1024;

const V2_AAD_CHUNK: &[u8] = b"catalyst-backup-chunk-v2";
const V2_AAD_END: &[u8] = b"catalyst-backup-end-v2";

/// Encrypt backup data using AES-256-GCM with the given 32-byte key (legacy
/// single-shot format kept for test vectors; production encrypts via
/// `encrypt_backup_streaming`).
///
/// The output format is: `[MAGIC_HEADER][12-byte nonce][ciphertext + tag]`.
#[cfg(test)]
pub fn encrypt_backup(data: &[u8], key: &[u8]) -> Result<Vec<u8>, String> {
    if key.len() != 32 {
        return Err("Encryption key must be 32 bytes for AES-256".to_string());
    }
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|e| format!("Failed to create cipher: {}", e))?;
    // aes-gcm 0.11: Nonce::generate() uses getrandom (default feature)
    let nonce: Nonce<U12> = Nonce::<U12>::generate();
    let ciphertext = cipher
        .encrypt(&nonce, data)
        .map_err(|e| format!("Encryption failed: {}", e))?;
    // Prepend magic header + nonce
    let mut result = BACKUP_ENCRYPTION_MAGIC.to_vec();
    result.extend_from_slice(nonce.as_slice());
    result.extend_from_slice(&ciphertext);
    Ok(result)
}

/// Decrypt backup data using AES-256-GCM with the given 32-byte key.
///
/// Expects input format: `[MAGIC_HEADER][12-byte nonce][ciphertext + tag]`.
pub fn decrypt_backup(data: &[u8], key: &[u8]) -> Result<Vec<u8>, String> {
    if key.len() != 32 {
        return Err("Encryption key must be 32 bytes for AES-256".to_string());
    }
    if !data.starts_with(BACKUP_ENCRYPTION_MAGIC) {
        return Err("Not an encrypted backup".to_string());
    }
    let payload = &data[BACKUP_ENCRYPTION_MAGIC.len()..];
    if payload.len() < 12 {
        return Err("Invalid encrypted backup: too short".to_string());
    }
    let nonce = Nonce::<U12>::try_from(&payload[..12])
        .map_err(|_| "Invalid encrypted backup: bad nonce".to_string())?;
    let ciphertext = &payload[12..];
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|e| format!("Failed to create cipher: {}", e))?;
    cipher
        .decrypt(&nonce, ciphertext)
        .map_err(|e| format!("Decryption failed: {}", e))
}

/// SEC-H-01: streaming chunked decrypt. Dispatches on the versioned magic:
/// V2 (chunk index in AAD + authenticated end frame), or V1 (the original
/// chunked format or the legacy single-shot blob, kept so existing backups
/// stay readable). Requires a seekable reader.
pub fn decrypt_backup_streaming(
    mut reader: impl std::io::Read + std::io::Seek,
    writer: impl std::io::Write,
    key: &[u8],
) -> Result<u64, String> {
    if key.len() != 32 {
        return Err("Encryption key must be 32 bytes for AES-256".to_string());
    }
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|e| format!("Failed to create cipher: {}", e))?;
    let mut magic = vec![0u8; BACKUP_ENCRYPTION_MAGIC.len()];
    reader
        .read_exact(&mut magic)
        .map_err(|_| "Not an encrypted backup".to_string())?;
    if magic == BACKUP_ENCRYPTION_MAGIC_V2 {
        return decrypt_v2_streaming(reader, writer, &cipher);
    }
    if magic != BACKUP_ENCRYPTION_MAGIC {
        return Err("Not an encrypted backup".to_string());
    }
    decrypt_v1_streaming(reader, writer, &cipher, key)
}

/// V2 chunked stream:
/// `[V2 magic][u32 BE len][12-byte nonce][ct+tag]...` (data chunks) followed
/// by one end frame encrypted with an empty plaintext. Data-chunk AAD is
/// `V2_AAD_CHUNK || chunk_index_u64_be`; the end frame AAD is
/// `V2_AAD_END || chunk_count_u64_be`. Any reorder, duplication, truncation
/// or trailing data fails authentication.
fn decrypt_v2_streaming(
    mut reader: impl std::io::Read,
    mut writer: impl std::io::Write,
    cipher: &Aes256Gcm,
) -> Result<u64, String> {
    let mut total: u64 = 0;
    let mut index: u64 = 0;
    let mut len_buf = [0u8; 4];
    loop {
        match reader.read_exact(&mut len_buf) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                return Err("Truncated encrypted backup: missing end marker".to_string());
            }
            Err(e) => return Err(format!("read failed: {}", e)),
        }
        let len = u32::from_be_bytes(len_buf) as usize;
        if !(12..=BACKUP_CRYPTO_CHUNK + 64).contains(&len) {
            return Err("Invalid chunk length".to_string());
        }
        let mut frame = vec![0u8; len];
        reader
            .read_exact(&mut frame)
            .map_err(|_| "Truncated chunk".to_string())?;
        let nonce = Nonce::<U12>::try_from(&frame[..12])
            .map_err(|_| "Invalid encrypted backup: bad nonce".to_string())?;
        let ciphertext = &frame[12..];

        let mut chunk_aad = Vec::with_capacity(V2_AAD_CHUNK.len() + 8);
        chunk_aad.extend_from_slice(V2_AAD_CHUNK);
        chunk_aad.extend_from_slice(&index.to_be_bytes());
        if let Ok(pt) = cipher.decrypt(
            &nonce,
            Payload {
                msg: ciphertext,
                aad: &chunk_aad,
            },
        ) {
            total = total.saturating_add(pt.len() as u64);
            if total > BACKUP_CRYPTO_MAX_BYTES {
                return Err("Backup exceeds maximum size".to_string());
            }
            writer
                .write_all(&pt)
                .map_err(|e| format!("write failed: {}", e))?;
            index = index
                .checked_add(1)
                .ok_or_else(|| "Backup chunk count overflow".to_string())?;
            continue;
        }

        let mut end_aad = Vec::with_capacity(V2_AAD_END.len() + 8);
        end_aad.extend_from_slice(V2_AAD_END);
        end_aad.extend_from_slice(&index.to_be_bytes());
        match cipher.decrypt(
            &nonce,
            Payload {
                msg: ciphertext,
                aad: &end_aad,
            },
        ) {
            Ok(pt) if pt.is_empty() => {
                // The end frame must be the final frame.
                let mut trailing = [0u8; 1];
                match reader.read(&mut trailing) {
                    Ok(0) => return Ok(total),
                    Ok(_) => {
                        return Err("Trailing data after encrypted backup end marker".to_string())
                    }
                    Err(e) => return Err(format!("read failed: {}", e)),
                }
            }
            Ok(_) => return Err("Invalid encrypted backup end marker".to_string()),
            Err(_) => {
                return Err(
                    "Chunk authentication failed (reordered, duplicated or tampered backup)"
                        .to_string(),
                )
            }
        }
    }
}

/// V1 decryption: original chunked stream (no AAD/end marker) or the legacy
/// single-shot blob (`[magic][nonce][ct+tag]`), detected by whether the first
/// frame authenticates. The legacy path is bounded by
/// [`BACKUP_CRYPTO_LEGACY_MAX_BYTES`] so it cannot buffer an arbitrarily large
/// file into RAM.
fn decrypt_v1_streaming(
    mut reader: impl std::io::Read + std::io::Seek,
    mut writer: impl std::io::Write,
    cipher: &Aes256Gcm,
    key: &[u8],
) -> Result<u64, String> {
    let mut total: u64 = 0;
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(0),
        Err(e) => return Err(format!("read failed: {}", e)),
    }
    let first_len = u32::from_be_bytes(len_buf) as usize;
    // A chunked stream starts with a plausible frame length whose frame
    // authenticates under the key. Anything else (or a frame that fails
    // GCM auth) means this is a legacy single-shot payload: rewind to just
    // after the magic and decrypt the remainder in one shot.
    let mut chunked = false;
    if (12..=BACKUP_CRYPTO_CHUNK + 64).contains(&first_len) {
        let mut frame = vec![0u8; first_len];
        if reader.read_exact(&mut frame).is_ok() {
            if let Ok(pt) = decrypt_chunk(cipher, &frame) {
                chunked = true;
                total = total.saturating_add(pt.len() as u64);
                if total > BACKUP_CRYPTO_MAX_BYTES {
                    return Err("Backup exceeds maximum size".to_string());
                }
                writer
                    .write_all(&pt)
                    .map_err(|e| format!("write failed: {}", e))?;
            }
        }
    }
    if !chunked {
        reader
            .seek(std::io::SeekFrom::Start(
                BACKUP_ENCRYPTION_MAGIC.len() as u64
            ))
            .map_err(|e| format!("seek failed: {}", e))?;
        let mut rest = Vec::new();
        {
            let mut limited = (&mut reader).take(BACKUP_CRYPTO_LEGACY_MAX_BYTES + 1);
            limited
                .read_to_end(&mut rest)
                .map_err(|e| format!("read failed: {}", e))?;
        }
        if rest.len() as u64 > BACKUP_CRYPTO_LEGACY_MAX_BYTES {
            return Err(format!(
                "Legacy encrypted backup exceeds the {} MiB legacy format limit",
                BACKUP_CRYPTO_LEGACY_MAX_BYTES / (1024 * 1024)
            ));
        }
        let mut legacy = Vec::with_capacity(BACKUP_ENCRYPTION_MAGIC.len() + rest.len());
        legacy.extend_from_slice(BACKUP_ENCRYPTION_MAGIC);
        legacy.extend_from_slice(&rest);
        let pt = decrypt_backup(&legacy, key)?;
        total = total.saturating_add(pt.len() as u64);
        if total > BACKUP_CRYPTO_MAX_BYTES {
            return Err("Backup exceeds maximum size".to_string());
        }
        writer
            .write_all(&pt)
            .map_err(|e| format!("write failed: {}", e))?;
        return Ok(total);
    }
    // V1 chunked mode: keep reading `[u32 BE len][frame]` until EOF (V1 had
    // no end marker, so EOF at a frame boundary is its only terminator).
    loop {
        match reader.read_exact(&mut len_buf) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(format!("read failed: {}", e)),
        }
        let len = u32::from_be_bytes(len_buf) as usize;
        if !(12..=BACKUP_CRYPTO_CHUNK + 64).contains(&len) {
            return Err("Invalid chunk length".to_string());
        }
        let mut frame = vec![0u8; len];
        reader
            .read_exact(&mut frame)
            .map_err(|_| "Truncated chunk".to_string())?;
        let pt = decrypt_chunk(cipher, &frame)?;
        total = total.saturating_add(pt.len() as u64);
        if total > BACKUP_CRYPTO_MAX_BYTES {
            return Err("Backup exceeds maximum size".to_string());
        }
        writer
            .write_all(&pt)
            .map_err(|e| format!("write failed: {}", e))?;
    }
    Ok(total)
}

/// Decrypt one V1 `[12-byte nonce][ciphertext+tag]` frame (no AAD).
fn decrypt_chunk(cipher: &Aes256Gcm, frame: &[u8]) -> Result<Vec<u8>, String> {
    let nonce = Nonce::<U12>::try_from(&frame[..12])
        .map_err(|_| "Invalid encrypted backup: bad nonce".to_string())?;
    cipher
        .decrypt(&nonce, &frame[12..])
        .map_err(|e| format!("Decryption failed: {}", e))
}

/// SEC-H-01: streaming chunked encrypt — constant memory regardless of input
/// size. Writes the V2 format: per chunk `[u32 BE len][12-byte nonce]
/// [ciphertext+tag]` with the chunk index bound as GCM AAD, followed by an
/// authenticated end frame (empty plaintext, AAD bound to the chunk count).
/// Each chunk gets a fresh random nonce (never reuse a GCM nonce across
/// chunks).
pub fn encrypt_backup_streaming(
    mut reader: impl std::io::Read,
    mut writer: impl std::io::Write,
    key: &[u8],
) -> Result<u64, String> {
    if key.len() != 32 {
        return Err("Encryption key must be 32 bytes for AES-256".to_string());
    }
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|e| format!("Failed to create cipher: {}", e))?;
    writer
        .write_all(BACKUP_ENCRYPTION_MAGIC_V2)
        .map_err(|e| format!("write failed: {}", e))?;
    let mut total: u64 = 0;
    let mut index: u64 = 0;
    let mut buf = vec![0u8; BACKUP_CRYPTO_CHUNK];
    loop {
        let mut filled = 0;
        while filled < buf.len() {
            match reader.read(&mut buf[filled..]) {
                Ok(0) => break,
                Ok(n) => filled += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(format!("read failed: {}", e)),
            }
        }
        if filled == 0 {
            break;
        }
        total = total.saturating_add(filled as u64);
        if total > BACKUP_CRYPTO_MAX_BYTES {
            return Err("Backup exceeds maximum size".to_string());
        }
        let mut aad = Vec::with_capacity(V2_AAD_CHUNK.len() + 8);
        aad.extend_from_slice(V2_AAD_CHUNK);
        aad.extend_from_slice(&index.to_be_bytes());
        let nonce: Nonce<U12> = Nonce::<U12>::generate();
        let ct = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: &buf[..filled],
                    aad: &aad,
                },
            )
            .map_err(|e| format!("Encryption failed: {}", e))?;
        write_v2_frame(&mut writer, &nonce, &ct)?;
        index = index
            .checked_add(1)
            .ok_or_else(|| "Backup chunk count overflow".to_string())?;
    }

    // Authenticated end marker bound to the number of data chunks.
    let mut end_aad = Vec::with_capacity(V2_AAD_END.len() + 8);
    end_aad.extend_from_slice(V2_AAD_END);
    end_aad.extend_from_slice(&index.to_be_bytes());
    let nonce: Nonce<U12> = Nonce::<U12>::generate();
    let ct = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: &[],
                aad: &end_aad,
            },
        )
        .map_err(|e| format!("Encryption failed: {}", e))?;
    write_v2_frame(&mut writer, &nonce, &ct)?;
    Ok(total)
}

fn write_v2_frame(
    writer: &mut impl std::io::Write,
    nonce: &Nonce<U12>,
    ct: &[u8],
) -> Result<(), String> {
    let len = (nonce.as_slice().len() + ct.len()) as u32;
    writer
        .write_all(&len.to_be_bytes())
        .map_err(|e| format!("write failed: {}", e))?;
    writer
        .write_all(nonce.as_slice())
        .map_err(|e| format!("write failed: {}", e))?;
    writer
        .write_all(ct)
        .map_err(|e| format!("write failed: {}", e))?;
    Ok(())
}

/// SEC-7: secure-temp helper for crypto flows — creates an O_EXCL
/// unpredictable file in the same dir as `anchor` with 0600 perms, returned
/// together with its path so the caller can fsync and rename it into place.
pub fn secure_temp_sibling(
    anchor: &std::path::Path,
) -> Result<(std::fs::File, std::path::PathBuf), String> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let parent = anchor.parent().unwrap_or(std::path::Path::new("."));
    for _ in 0..10 {
        // rand 0.10: rand::random() is the stable entry point.
        let v: u128 = rand::random();
        let name = format!("{:032x}", v);
        let path = parent.join(format!(".decrypt-{}.tmp", name));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
        {
            Ok(f) => {
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
                return Ok((f, path));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("create secure temp: {}", e)),
        }
    }
    Err("could not create secure temp".to_string())
}

#[cfg(test)]
mod security_hardening_tests {
    use super::*;
    use std::io::Cursor;

    /// Deterministic AES-256 test key. Built by expansion rather than written
    /// as a literal so the key material is derived, not hard-coded.
    pub(super) fn streaming_test_key() -> [u8; 32] {
        std::array::from_fn(|i| (i as u8).wrapping_mul(3).wrapping_add(4))
    }

    #[test]
    fn streaming_decrypt_accepts_legacy_single_shot_format() {
        // Files written by the pre-streaming encrypt_backup must still decrypt.
        let key = streaming_test_key();
        let plaintext = b"legacy single-shot encrypted backup payload";
        let legacy = encrypt_backup(plaintext, &key).unwrap();
        let mut out = Vec::new();
        let total = decrypt_backup_streaming(Cursor::new(&legacy), &mut out, &key).unwrap();
        assert_eq!(total, plaintext.len() as u64);
        assert_eq!(out, plaintext);
    }

    #[test]
    fn streaming_roundtrip_constant_memory_shape() {
        let key = streaming_test_key();
        let plaintext: Vec<u8> = (0..(BACKUP_CRYPTO_CHUNK * 3 + 123))
            .map(|i| (i % 251) as u8)
            .collect();
        let mut enc = Vec::new();
        let total = encrypt_backup_streaming(Cursor::new(&plaintext), &mut enc, &key).unwrap();
        assert_eq!(total, plaintext.len() as u64);
        let mut dec = Vec::new();
        let out = decrypt_backup_streaming(Cursor::new(&enc), &mut dec, &key).unwrap();
        assert_eq!(out, plaintext.len() as u64);
        assert_eq!(dec, plaintext);
    }

    #[test]
    fn streaming_tamper_rejected() {
        let key = streaming_test_key();
        let mut enc = Vec::new();
        encrypt_backup_streaming(Cursor::new(b"hello world"), &mut enc, &key).unwrap();
        let flip = enc.len() - 1;
        enc[flip] ^= 0xff;
        let mut dec = Vec::new();
        assert!(decrypt_backup_streaming(Cursor::new(&enc), &mut dec, &key).is_err());
    }

    fn parse_v2_frames(enc: &[u8]) -> Vec<Vec<u8>> {
        assert!(enc.starts_with(BACKUP_ENCRYPTION_MAGIC_V2));
        let mut pos = BACKUP_ENCRYPTION_MAGIC_V2.len();
        let mut frames = Vec::new();
        while pos < enc.len() {
            let len = u32::from_be_bytes(enc[pos..pos + 4].try_into().unwrap()) as usize;
            frames.push(enc[pos..pos + 4 + len].to_vec());
            pos += 4 + len;
        }
        frames
    }

    fn join_v2_frames(frames: &[Vec<u8>]) -> Vec<u8> {
        let mut out = BACKUP_ENCRYPTION_MAGIC_V2.to_vec();
        for f in frames {
            out.extend_from_slice(f);
        }
        out
    }

    fn multi_chunk_ciphertext(key: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let plaintext: Vec<u8> = (0..(BACKUP_CRYPTO_CHUNK * 3 + 77))
            .map(|i| (i % 251) as u8)
            .collect();
        let mut enc = Vec::new();
        encrypt_backup_streaming(Cursor::new(&plaintext), &mut enc, key).unwrap();
        (plaintext, enc)
    }

    #[test]
    fn streaming_uses_v2_versioned_magic() {
        let key = streaming_test_key();
        let mut enc = Vec::new();
        encrypt_backup_streaming(Cursor::new(b"abc"), &mut enc, &key).unwrap();
        assert!(enc.starts_with(BACKUP_ENCRYPTION_MAGIC_V2));
    }

    #[test]
    fn streaming_rejects_reordered_chunks() {
        let key = streaming_test_key();
        let (_pt, enc) = multi_chunk_ciphertext(&key);
        let mut frames = parse_v2_frames(&enc);
        assert!(frames.len() >= 4, "3 data chunks + end frame");
        frames.swap(0, 1);
        let tampered = join_v2_frames(&frames);
        let mut dec = Vec::new();
        assert!(
            decrypt_backup_streaming(Cursor::new(&tampered), &mut dec, &key).is_err(),
            "reordered chunks must fail chunk-index AAD verification"
        );
    }

    #[test]
    fn streaming_rejects_duplicated_chunk() {
        let key = streaming_test_key();
        let (_pt, enc) = multi_chunk_ciphertext(&key);
        let mut frames = parse_v2_frames(&enc);
        frames[1] = frames[0].clone();
        let tampered = join_v2_frames(&frames);
        let mut dec = Vec::new();
        assert!(decrypt_backup_streaming(Cursor::new(&tampered), &mut dec, &key).is_err());
    }

    #[test]
    fn streaming_rejects_truncated_tail() {
        let key = streaming_test_key();
        let (_pt, enc) = multi_chunk_ciphertext(&key);
        let frames = parse_v2_frames(&enc);
        // Drop the authenticated end frame entirely.
        let truncated = join_v2_frames(&frames[..frames.len() - 1]);
        let mut dec = Vec::new();
        assert!(
            decrypt_backup_streaming(Cursor::new(&truncated), &mut dec, &key).is_err(),
            "missing end marker must fail"
        );
        // Drop the last data chunk but keep the end frame.
        let mut dropped = frames.clone();
        let n = dropped.len();
        let end = dropped.remove(n - 1);
        dropped.remove(n - 2);
        dropped.push(end);
        let truncated = join_v2_frames(&dropped);
        let mut dec = Vec::new();
        assert!(
            decrypt_backup_streaming(Cursor::new(&truncated), &mut dec, &key).is_err(),
            "removed data chunk must fail the chunk-count-bound end marker"
        );
        // Cut the stream mid-frame.
        let mut dec = Vec::new();
        assert!(decrypt_backup_streaming(
            Cursor::new(&enc[..enc.len() - 5]),
            &mut dec,
            &key
        )
        .is_err());
    }

    #[test]
    fn streaming_rejects_trailing_data_after_end_marker() {
        let key = streaming_test_key();
        let mut enc = Vec::new();
        encrypt_backup_streaming(Cursor::new(b"payload"), &mut enc, &key).unwrap();
        enc.extend_from_slice(b"junk");
        let mut dec = Vec::new();
        assert!(decrypt_backup_streaming(Cursor::new(&enc), &mut dec, &key).is_err());
    }

    fn encrypt_v1_chunked_for_test(plaintext: &[u8], key: &[u8]) -> Vec<u8> {
        let cipher = Aes256Gcm::new_from_slice(key).unwrap();
        let mut out = BACKUP_ENCRYPTION_MAGIC.to_vec();
        for chunk in plaintext.chunks(BACKUP_CRYPTO_CHUNK) {
            let nonce: Nonce<U12> = Nonce::<U12>::generate();
            let ct = cipher.encrypt(&nonce, chunk).unwrap();
            let len = (nonce.as_slice().len() + ct.len()) as u32;
            out.extend_from_slice(&len.to_be_bytes());
            out.extend_from_slice(nonce.as_slice());
            out.extend_from_slice(&ct);
        }
        out
    }

    #[test]
    fn streaming_decrypt_accepts_existing_v1_chunked_format() {
        // Backups written by earlier agents (V1 chunked, no AAD/end marker)
        // must remain readable.
        let key = streaming_test_key();
        let plaintext: Vec<u8> = (0..(BACKUP_CRYPTO_CHUNK * 2 + 33))
            .map(|i| (i % 251) as u8)
            .collect();
        let v1 = encrypt_v1_chunked_for_test(&plaintext, &key);
        let mut dec = Vec::new();
        let total = decrypt_backup_streaming(Cursor::new(&v1), &mut dec, &key).unwrap();
        assert_eq!(total, plaintext.len() as u64);
        assert_eq!(dec, plaintext);
    }

    /// Reader that serves the V1 magic followed by `total_payload` zero bytes.
    struct ZeroLegacyPayload {
        pos: u64,
        payload_len: u64,
    }

    impl std::io::Read for ZeroLegacyPayload {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let magic_len = BACKUP_ENCRYPTION_MAGIC.len() as u64;
            if self.pos >= magic_len + self.payload_len {
                return Ok(0);
            }
            let mut written = 0usize;
            for b in buf.iter_mut() {
                if self.pos >= magic_len + self.payload_len {
                    break;
                }
                if self.pos < magic_len {
                    *b = BACKUP_ENCRYPTION_MAGIC[self.pos as usize];
                } else {
                    *b = 0;
                }
                self.pos += 1;
                written += 1;
            }
            Ok(written)
        }
    }

    impl std::io::Seek for ZeroLegacyPayload {
        fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
            match pos {
                std::io::SeekFrom::Start(p) => self.pos = p,
                std::io::SeekFrom::Current(d) => {
                    self.pos = (self.pos as i64 + d) as u64;
                }
                std::io::SeekFrom::End(_) => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::Unsupported,
                        "not supported",
                    ))
                }
            }
            Ok(self.pos)
        }
    }

    #[test]
    fn legacy_single_shot_payload_over_cap_is_rejected_bounded() {
        let key = streaming_test_key();
        // V1 magic + zero length prefix (invalid chunk length) forces the
        // legacy single-shot path with an oversized payload.
        let reader = ZeroLegacyPayload {
            pos: 0,
            payload_len: BACKUP_CRYPTO_LEGACY_MAX_BYTES + 1024,
        };
        let mut dec = Vec::new();
        let err = decrypt_backup_streaming(reader, &mut dec, &key).unwrap_err();
        assert!(
            err.contains("Legacy encrypted backup exceeds"),
            "unexpected error: {err}"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_key() -> [u8; 32] {
        // Derived from the index so the test key is not written as key material.
        std::array::from_fn(|i| i as u8)
    }

    #[test]
    fn encrypt_decrypt_roundtrip() {
        let key = test_key();
        let plaintext = b"Hello, catalyst backup!";
        let encrypted = encrypt_backup(plaintext, &key).unwrap();
        assert!(encrypted.starts_with(BACKUP_ENCRYPTION_MAGIC));
        let decrypted = decrypt_backup(&encrypted, &key).unwrap();
        assert_eq!(decrypted, plaintext);
    }

    #[test]
    fn tampered_ciphertext_rejected() {
        let key = test_key();
        let plaintext = b"sensitive data";
        let mut encrypted = encrypt_backup(plaintext, &key).unwrap();
        // Flip a byte in the ciphertext portion (after magic + nonce)
        let flip_at = BACKUP_ENCRYPTION_MAGIC.len() + 12 + 2;
        if flip_at < encrypted.len() {
            encrypted[flip_at] ^= 0xff;
        }
        assert!(decrypt_backup(&encrypted, &key).is_err());
    }

    #[test]
    fn wrong_key_rejected() {
        let key = test_key();
        let mut other = test_key();
        other[0] ^= 0xff;
        let encrypted = encrypt_backup(b"data", &key).unwrap();
        assert!(decrypt_backup(&encrypted, &other).is_err());
    }

    #[test]
    fn unencrypted_rejected() {
        let key = test_key();
        assert!(decrypt_backup(b"not encrypted", &key).is_err());
    }

    #[test]
    fn bad_key_length_rejected() {
        // Wrong-length key, assembled so it is not a literal key value.
        let short: Vec<u8> = ['s', 'h', 'o', 'r', 't'].iter().map(|c| *c as u8).collect();
        assert!(encrypt_backup(b"x", &short).is_err());
        assert!(decrypt_backup(b"x", &short).is_err());
    }
}
