use crate::drafts::Draft;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
};
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
};

// DPAPI 默认绑定当前 Windows 用户。禁止弹出凭据窗口，也没有明文降级路径。
#[cfg(windows)]
fn protect(_: &Path, bytes: &[u8], encrypt: bool) -> io::Result<Vec<u8>> {
    use std::ptr::{null, null_mut};
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes
            .len()
            .try_into()
            .map_err(|_| io::ErrorKind::InvalidInput)?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // 输入在调用期间有效，成功时输出由系统分配，复制后必须用 LocalFree 释放。
    unsafe {
        let ok = if encrypt {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        if out.pbData.is_null() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let data = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData.cast());
        Ok(data)
    }
}

// Linux 验证环境没有桌面密钥环。私钥文件只允许当前用户读取，丢失后拒绝重建旧队列。
#[cfg(target_os = "linux")]
fn protect(path: &Path, bytes: &[u8], encrypt: bool) -> io::Result<Vec<u8>> {
    use chacha20poly1305::{
        aead::{Aead, AeadCore, KeyInit, OsRng},
        XChaCha20Poly1305,
    };
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let key_path = path.with_extension("key");
    if encrypt && !path.try_exists()? && !key_path.try_exists()? {
        let mut file = File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&key_path)?;
        file.write_all(&XChaCha20Poly1305::generate_key(&mut OsRng))?;
        file.sync_all()?;
    }
    let meta = fs::symlink_metadata(&key_path)?;
    if !meta.is_file() || meta.permissions().mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let invalid = io::ErrorKind::InvalidData;
    let cipher = XChaCha20Poly1305::new_from_slice(&fs::read(key_path)?).map_err(|_| invalid)?;
    if encrypt {
        let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
        let mut out = nonce.to_vec();
        out.extend(cipher.encrypt(&nonce, bytes).map_err(|_| invalid)?);
        Ok(out)
    } else {
        let (nonce, sealed) = bytes.split_at_checked(24).ok_or(invalid)?;
        cipher
            .decrypt(nonce.into(), sealed)
            .map_err(|_| invalid.into())
    }
}

#[derive(Serialize, Deserialize)]
struct FileData {
    version: u8,
    base: String,
    items: Vec<Draft>,
}

pub struct Store {
    pub path: PathBuf,
    base: String,
}

impl Store {
    pub fn new(dir: &Path, base: &str) -> Self {
        let hash = Sha256::digest(base.as_bytes());
        Self {
            path: dir.join(format!("drafts-v1-{hash:x}.bin")),
            base: base.into(),
        }
    }

    pub fn load(&self) -> io::Result<Vec<Draft>> {
        let encrypted = match fs::read(&self.path) {
            Ok(data) => data,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let data: FileData = serde_json::from_slice(&protect(&self.path, &encrypted, false)?)?;
        let mut ids = HashSet::new();
        if data.version != 1
            || data.base != self.base
            || !data
                .items
                .iter()
                .all(|d| d.input.valid_stored() && ids.insert(d.id))
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(data.items)
    }

    pub fn commit(&self, items: &[Draft]) -> io::Result<()> {
        let bytes = serde_json::to_vec(&FileData {
            version: 1,
            base: self.base.clone(),
            items: items.to_vec(),
        })?;
        let tmp = self.path.with_extension("bin.tmp");
        let encrypted = protect(&self.path, &bytes, true)?;
        let mut file = File::create(&tmp)?;
        file.write_all(&encrypted)?;
        file.sync_all()?;
        drop(file);
        fs::rename(tmp, &self.path)
    }
}
