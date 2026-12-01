use ide_core::{IdeError, IdeResult};
use ide_ssh::secrets::SecretFile;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};

const SECRET_KEY: &str = "tower-ai-quota-headers";
const CHUNK_PREFIX: &str = "tower-ai-quota-part-";
// Windows 凭据库按 UTF-16 限制单条 2560 字节。
const CHUNK_UNITS: usize = 1000;
const MAX_CHUNKS: usize = 256;
static LOCK: Mutex<()> = Mutex::new(());
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Deserialize, Serialize)]
struct Manifest {
    version: u8,
    generation: String,
    chunks: usize,
}

/// 锁定额度凭据操作
fn lock() -> IdeResult<MutexGuard<'static, ()>> {
    LOCK.lock().map_err(|_| IdeError::unavailable("Tower AI credential storage is unavailable"))
}

/// 按 UTF-16 长度分割凭据
fn split_secret(secret: &str) -> Vec<String> {
    let mut chunks = Vec::new();
    let mut part = String::new();
    let mut units = 0;
    for ch in secret.chars() {
        let width = ch.len_utf16();
        if units + width > CHUNK_UNITS {
            chunks.push(std::mem::take(&mut part));
            units = 0;
        }
        part.push(ch);
        units += width;
    }
    if !part.is_empty() {
        chunks.push(part);
    }
    chunks
}

/// 生成不含凭据的分段前缀
fn new_prefix() -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    format!("{CHUNK_PREFIX}{now:x}-{:x}-{:x}-", std::process::id(), NEXT_GENERATION.fetch_add(1, Ordering::Relaxed))
}

/// 清理指定批次的凭据分段
fn remove_prefix(store: &SecretFile, prefix: &str) {
    for key in store.keys().into_iter().filter(|key| key.starts_with(prefix)) {
        store.delete(&key);
    }
}

/// 读取分段或旧格式凭据
pub(super) fn read_secret(store: &SecretFile) -> IdeResult<String> {
    // 锁定额度凭据操作
    let _guard = lock()?;
    let value =
        store.get(SECRET_KEY).ok_or_else(|| IdeError::unavailable("Tower AI credentials are not configured"))?;
    if serde_json::from_str::<Vec<(String, String)>>(&value).is_ok() {
        return Ok(value);
    }
    let manifest: Manifest =
        serde_json::from_str(&value).map_err(|_| IdeError::unavailable("Saved Tower AI credentials are incomplete"))?;
    if manifest.version != 1
        || manifest.chunks == 0
        || manifest.chunks > MAX_CHUNKS
        || !manifest.generation.starts_with(CHUNK_PREFIX)
        || !manifest.generation[CHUNK_PREFIX.len()..].chars().all(|c| c.is_ascii_hexdigit() || c == '-')
    {
        return Err(IdeError::unavailable("Saved Tower AI credentials are incomplete"));
    }
    let mut secret = String::new();
    for index in 0..manifest.chunks {
        let key = format!("{}{index}", manifest.generation);
        let chunk =
            store.get(&key).ok_or_else(|| IdeError::unavailable("Saved Tower AI credentials are incomplete"))?;
        if chunk.encode_utf16().count() > CHUNK_UNITS {
            return Err(IdeError::unavailable("Saved Tower AI credentials are incomplete"));
        }
        secret.push_str(&chunk);
    }
    Ok(secret)
}

/// 分段保存凭据并反查
pub(super) fn save_secret(store: &SecretFile, secret: &str) -> IdeResult<()> {
    // 锁定额度凭据操作
    let _guard = lock()?;
    // 按 UTF-16 长度分割凭据
    let chunks = split_secret(secret);
    if chunks.is_empty() || chunks.len() > MAX_CHUNKS {
        return Err(IdeError::invalid("Tower AI credentials are too long"));
    }
    // 生成不含凭据的分段前缀
    let generation = new_prefix();
    for (index, chunk) in chunks.iter().enumerate() {
        let key = format!("{generation}{index}");
        if store.set(&key, chunk).is_err() || store.get(&key).as_deref() != Some(chunk.as_str()) {
            // 清理指定批次的凭据分段
            remove_prefix(store, &generation);
            return Err(IdeError::unavailable("Cannot save Tower AI credentials securely"));
        }
    }
    let manifest =
        serde_json::to_string(&Manifest { version: 1, generation: generation.clone(), chunks: chunks.len() })
            .map_err(|_| IdeError::internal("Cannot encode Tower AI credential metadata"))?;
    let previous = store.get(SECRET_KEY);
    if store.set(SECRET_KEY, &manifest).is_err() || store.get(SECRET_KEY).as_deref() != Some(manifest.as_str()) {
        let restored = match previous {
            Some(ref value) => store.set(SECRET_KEY, value).is_ok() && store.get(SECRET_KEY).as_deref() == Some(value),
            None => {
                store.delete(SECRET_KEY);
                store.get(SECRET_KEY).is_none()
            }
        };
        if restored {
            // 清理指定批次的凭据分段
            remove_prefix(store, &generation);
        }
        return Err(IdeError::unavailable("Cannot save Tower AI credentials securely"));
    }
    for key in store.keys().into_iter().filter(|key| key.starts_with(CHUNK_PREFIX) && !key.starts_with(&generation)) {
        store.delete(&key);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_ssh::secrets::{StoreError, StoreResult, Vault};
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};

    struct LimitedVault {
        entries: Mutex<BTreeMap<(String, String), String>>,
        fail_after: AtomicIsize,
        fail_manifest_once: AtomicBool,
    }

    impl Default for LimitedVault {
        /// 创建受限的模拟凭据库
        fn default() -> Self {
            Self {
                entries: Mutex::new(BTreeMap::new()),
                fail_after: AtomicIsize::new(-1),
                fail_manifest_once: AtomicBool::new(false),
            }
        }
    }

    impl Vault for LimitedVault {
        /// 判断模拟凭据库是否可用
        fn available(&self) -> bool {
            true
        }

        /// 读取模拟凭据
        fn get(&self, service: &str, key: &str) -> StoreResult<String> {
            self.entries.lock().unwrap().get(&(service.into(), key.into())).cloned().ok_or(StoreError::NoEntry)
        }

        /// 模拟 Windows 长度限制
        fn set(&self, service: &str, key: &str, secret: &str) -> StoreResult<()> {
            if secret.encode_utf16().count() > 1280 {
                return Err(StoreError::TooLong("password".into(), 2560));
            }
            if key == SECRET_KEY && self.fail_manifest_once.swap(false, Ordering::Relaxed) {
                return Err(StoreError::NoDefaultStore);
            }
            if key.starts_with(CHUNK_PREFIX) {
                let remaining = self.fail_after.load(Ordering::Relaxed);
                if remaining == 0 {
                    return Err(StoreError::NoDefaultStore);
                }
                if remaining > 0 {
                    self.fail_after.fetch_sub(1, Ordering::Relaxed);
                }
            }
            self.entries.lock().unwrap().insert((service.into(), key.into()), secret.into());
            Ok(())
        }

        /// 删除模拟凭据
        fn delete(&self, service: &str, key: &str) -> StoreResult<()> {
            self.entries.lock().unwrap().remove(&(service.into(), key.into())).map(|_| ()).ok_or(StoreError::NoEntry)
        }
    }

    /// 创建隔离的凭据测试存储
    fn test_store() -> (tempfile::TempDir, SecretFile, Arc<LimitedVault>) {
        let dir = tempfile::tempdir().unwrap();
        let vault = Arc::new(LimitedVault::default());
        let store = SecretFile::with_vault(dir.path().join("credentials.json"), |_| None, vault.clone());
        (dir, store, vault)
    }

    #[test]
    /// 长凭据分段后可反查并替换
    fn saves_long_credentials_and_replaces_old_chunks() {
        // 创建隔离的凭据测试存储
        let (dir, store, vault) = test_store();
        let old = format!("{}😀{}", "a".repeat(999), "b".repeat(4500));
        // 分段保存凭据并反查
        save_secret(&store, &old).unwrap();
        // 读取分段或旧格式凭据
        assert_eq!(read_secret(&store).unwrap(), old);
        let new = "new-value".repeat(170);
        // 分段保存凭据并反查
        save_secret(&store, &new).unwrap();
        // 读取分段或旧格式凭据
        assert_eq!(read_secret(&store).unwrap(), new);
        let reopened = SecretFile::with_vault(dir.path().join("credentials.json"), |_| None, vault);
        // 读取分段或旧格式凭据
        assert_eq!(read_secret(&reopened).unwrap(), new);
        assert_eq!(store.keys().len(), 3);
        let index = std::fs::read_to_string(dir.path().join("credentials.json")).unwrap();
        assert!(!index.contains("new-value"));
    }

    #[test]
    /// 分段保存失败保留原凭据
    fn failed_chunk_keeps_existing_credentials() {
        // 创建隔离的凭据测试存储
        let (_dir, store, vault) = test_store();
        // 分段保存凭据并反查
        save_secret(&store, &"old".repeat(800)).unwrap();
        let old_keys = store.keys();
        vault.fail_after.store(1, Ordering::Relaxed);
        // 分段保存凭据并反查
        assert!(save_secret(&store, &"new".repeat(900)).is_err());
        // 读取分段或旧格式凭据
        assert_eq!(read_secret(&store).unwrap(), "old".repeat(800));
        assert_eq!(store.keys(), old_keys);
    }

    #[test]
    /// 清单写入失败时保留原凭据
    fn failed_manifest_keeps_existing_credentials() {
        // 创建隔离的凭据测试存储
        let (_dir, store, vault) = test_store();
        // 分段保存凭据并反查
        save_secret(&store, &"old".repeat(800)).unwrap();
        let old_keys = store.keys();
        vault.fail_manifest_once.store(true, Ordering::Relaxed);
        // 分段保存凭据并反查
        assert!(save_secret(&store, &"new".repeat(900)).is_err());
        // 读取分段或旧格式凭据
        assert_eq!(read_secret(&store).unwrap(), "old".repeat(800));
        assert_eq!(store.keys(), old_keys);
    }

    #[test]
    /// 兼容旧格式凭据
    fn reads_legacy_credentials() {
        // 创建隔离的凭据测试存储
        let (_dir, store, _) = test_store();
        let legacy = r#"[["cookie","old-token"]]"#;
        store.set(SECRET_KEY, legacy).unwrap();
        // 读取分段或旧格式凭据
        assert_eq!(read_secret(&store).unwrap(), legacy);
        // 分段保存凭据并反查
        save_secret(&store, &"replacement".repeat(300)).unwrap();
        // 读取分段或旧格式凭据
        assert_eq!(read_secret(&store).unwrap(), "replacement".repeat(300));
    }
}
